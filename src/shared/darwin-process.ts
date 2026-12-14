import { isRecord } from "./unknown.ts";

const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_SIZE = 136;
const SZOMB = 5;

// Byte offsets in macOS <sys/proc_info.h> `struct proc_bsdinfo` (little-endian arm64 & x86_64).
const OFFSET_PBI_STATUS = 4;
const OFFSET_PBI_PID = 12;
const OFFSET_PBI_PGID = 100;
const OFFSET_PBI_START_TVSEC = 120;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

type DlopenFn = (
  path: string,
  symbols: Readonly<
    Record<
      string,
      {
        readonly arguments: readonly string[];
        readonly return: string;
      }
    >
  >,
) => unknown;

type ProcPidInfoFn = (
  ...args: readonly [
    pid: number,
    flavor: number,
    arg: bigint,
    buffer: Uint8Array,
    buffersize: number,
  ]
) => number;

export interface DarwinProcessProbe {
  readonly identity: string;
  readonly pgid: number;
  readonly zombie: boolean;
  readonly startUtcMs: number;
}

function isDlopen(value: unknown): value is DlopenFn {
  return typeof value === "function";
}

function isProcPidInfo(value: unknown): value is ProcPidInfoFn {
  return typeof value === "function";
}

let cachedProcPidInfo: ProcPidInfoFn | null | undefined;
const scratch = new Uint8Array(PROC_BSDINFO_SIZE);
const scratchView = new DataView(scratch.buffer);

function getBuiltinFfiQuietly(): unknown {
  const original = Object.getOwnPropertyDescriptor(process, "emitWarning");
  const emitWarning = process.emitWarning.bind(process);
  const filtered: typeof process.emitWarning = (
    warning: string | Error,
    ...args: readonly unknown[]
  ) => {
    if (typeof warning === "string" && warning.includes("FFI is an experimental feature")) {
      return;
    }
    Reflect.apply(emitWarning, process, [warning, ...args]);
  };
  process.emitWarning = filtered;
  try {
    return process.getBuiltinModule("node:ffi");
  } finally {
    if (original !== undefined) {
      Object.defineProperty(process, "emitWarning", original);
    }
  }
}

function loadProcPidInfo(): ProcPidInfoFn | null {
  if (cachedProcPidInfo !== undefined) {
    return cachedProcPidInfo;
  }
  if (process.platform !== "darwin") {
    cachedProcPidInfo = null;
    return null;
  }
  try {
    const ffi = getBuiltinFfiQuietly();
    if (!isRecord(ffi) || !isDlopen(ffi.dlopen)) {
      cachedProcPidInfo = null;
      return null;
    }
    const lib = ffi.dlopen("/usr/lib/libproc.dylib", {
      proc_pidinfo: {
        arguments: ["int32", "int32", "uint64", "pointer", "int32"],
        return: "int32",
      },
    });
    if (!isRecord(lib) || !isRecord(lib.functions) || !isProcPidInfo(lib.functions.proc_pidinfo)) {
      cachedProcPidInfo = null;
      return null;
    }
    cachedProcPidInfo = lib.functions.proc_pidinfo;
    return cachedProcPidInfo;
  } catch {
    cachedProcPidInfo = null;
    return null;
  }
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Matches C-locale `/bin/ps -o lstart= -o pgid=` collapsed to single spaces. */
function formatDarwinBirthIdentity(startSec: number, pgid: number): string {
  const date = new Date(startSec * 1000);
  const day = DAYS[date.getDay()] ?? "Sun";
  const month = MONTHS[date.getMonth()] ?? "Jan";
  return `${day} ${month} ${date.getDate()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${date.getFullYear()} ${pgid}`;
}

/**
 * Reads macOS process birth/pgid/zombie metadata directly via `libproc.dylib` `proc_pidinfo`
 * without spawning `/bin/ps`. Returns `undefined` when `node:ffi` is unavailable or `proc_pidinfo`
 * cannot inspect the PID (e.g. dead, cross-user `EPERM`, or test-mocked PID), letting the caller
 * fall back to `/bin/ps`.
 */
export function readDarwinProcess(pid: number): DarwinProcessProbe | undefined {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  const procPidInfo = loadProcPidInfo();
  if (procPidInfo === null) {
    return undefined;
  }
  const written = procPidInfo(pid, PROC_PIDTBSDINFO, 0n, scratch, PROC_BSDINFO_SIZE);
  if (written < PROC_BSDINFO_SIZE) {
    return undefined;
  }
  const observedPid = scratchView.getUint32(OFFSET_PBI_PID, true);
  if (observedPid !== pid) {
    return undefined;
  }
  const status = scratchView.getUint32(OFFSET_PBI_STATUS, true);
  const pgid = scratchView.getUint32(OFFSET_PBI_PGID, true);
  const startSec = Number(scratchView.getBigUint64(OFFSET_PBI_START_TVSEC, true));
  if (!Number.isSafeInteger(startSec) || startSec <= 0) {
    return undefined;
  }
  return {
    identity: formatDarwinBirthIdentity(startSec, pgid),
    pgid,
    zombie: status === SZOMB,
    startUtcMs: startSec * 1000,
  };
}
