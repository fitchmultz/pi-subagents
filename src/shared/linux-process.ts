import { closeSync, openSync, readFileSync, readlinkSync } from "node:fs";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TIME_NS = /^time:\[\d+\]$/;
const TGID_LINE = /^Tgid:[ \t]+(\d+)$/m;
const PID_LINE = /^Pid:[ \t]+(\d+)$/m;
const NS_TGID_LINE = /^NStgid:[ \t]+(\d+)$/m;

// Keep the first numeric line readable by older brokers/spawn guards.
// starttime is /proc/<pid>/stat field 22, in clock ticks; never round it to Number.
const IDENTITY =
  /^linux-v1 ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) (pid:\[\d+\]) (time:\[\d+\]) (\d+)$/;

let cachedBootId: string | undefined;
let cachedTimeNamespace: string | undefined;

/** Kernel boot UUID is invariant for the boot; cache only verified reads. */
export function readBootId(): string | undefined {
  if (cachedBootId !== undefined) {
    return cachedBootId;
  }
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (UUID.test(bootId)) {
      cachedBootId = bootId;
      return bootId;
    }
  } catch {
    // Unavailable procfs proves nothing; never cache failures.
  }
  return undefined;
}

/** A saved Android boot UUID can rule out ownership without inspecting the PID. */
export function isPreviousAndroidBoot(boot: string | undefined): boolean {
  if (process.platform !== "android" || boot === undefined || !UUID.test(boot)) {
    return false;
  }
  const current = readBootId();
  return current !== undefined && boot !== current;
}

/** A process's own time namespace cannot change after creation; cache only verified reads. */
export function readTimeNamespace(): string | undefined {
  if (cachedTimeNamespace !== undefined) {
    return cachedTimeNamespace;
  }
  try {
    const namespace = readlinkSync("/proc/self/ns/time");
    if (TIME_NS.test(namespace)) {
      cachedTimeNamespace = namespace;
      return namespace;
    }
  } catch {
    // Unavailable procfs proves nothing; never cache failures.
  }
  return undefined;
}

interface LinuxBirth {
  readonly identity: string;
  readonly pgid: number;
  readonly zombie: boolean;
}

export function isLinuxBirth(identity: string): boolean {
  return IDENTITY.test(identity);
}

function processBirth(base: string, pid: number): LinuxBirth | undefined {
  const stat = readFileSync(`${base}/stat`, "utf8");
  // comm can contain spaces, newlines and ')'; fields after its final ')' are fixed.
  if (!stat.startsWith(`${pid} (`)) {
    return;
  }
  const closeParen = stat.lastIndexOf(")");
  if (closeParen < 0 || stat.slice(closeParen, closeParen + 2) !== ") ") {
    return;
  }
  const fields = stat.slice(closeParen + 2).split(/\s+/u);
  const state = fields[0];
  const pgid = Number(fields[2]); // field 5, from the same pinned read as field 22
  const startTicks = fields[19];
  if (startTicks === undefined || !/^\d+$/u.test(fields[2] ?? "") || !Number.isSafeInteger(pgid)) {
    return;
  }
  const bootId = readBootId();
  if (bootId === undefined) {
    return;
  }
  const pidNamespace = readlinkSync(`${base}/ns/pid`);
  // Linux applies the reader's time-namespace offset to stat.starttime.
  const timeNamespace = readTimeNamespace();
  if (timeNamespace === undefined) {
    return;
  }
  const identity = `linux-v1 ${bootId} ${pidNamespace} ${timeNamespace} ${startTicks}`;
  const zombie = state === "Z" || state === "X";
  return isLinuxBirth(identity) ? { identity, pgid, zombie } : undefined;
}

function threadGroupLeader(status: string, pid: number): number | undefined {
  const tgid = Number(TGID_LINE.exec(status)?.[1]);
  if (!Number.isSafeInteger(tgid) || tgid <= 0 || Number(PID_LINE.exec(status)?.[1]) !== pid) {
    return;
  }
  return tgid;
}

export function readLinuxProcess(
  pid: number,
): ({ tgid: number } & Partial<LinuxBirth>) | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  let fd: number | undefined;
  try {
    // A procfs mounted from an ancestor PID namespace has different PID numbers
    // from kill(2)/process.pid. Do not use that view to disprove broker identity.
    const self = readFileSync("/proc/self/status", "utf8");
    if (NS_TGID_LINE.exec(self)?.[1] !== String(process.pid)) {
      return undefined;
    }
    // Pin this proc directory so separate metadata reads cannot cross PID reuse.
    fd = openSync(`/proc/${pid}`, "r");
    const base = `/proc/self/fd/${fd}`;
    const status = readFileSync(`${base}/status`, "utf8");
    const tgid = threadGroupLeader(status, pid);
    if (tgid === undefined) {
      return;
    }
    // Node writes process.pid (the thread-group leader), never a worker TID.
    if (tgid !== pid) {
      return { tgid };
    }
    const birth = processBirth(base, pid);
    return birth && { tgid, ...birth };
  } catch {
    // Unavailable procfs, permissions or incomplete observations prove nothing.
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** True only when a live Linux PID provably names a different process than the identity. */
export function isLinuxProcessReplaced(
  pid: number,
  identity: string,
  current = readLinuxProcess(pid),
): boolean {
  if (!current) {
    return false;
  }
  if (current.tgid !== pid) {
    return true;
  }
  const saved = IDENTITY.exec(identity.trim());
  const actual = IDENTITY.exec(current.identity ?? "");
  if (!saved || !actual) {
    return false;
  }
  const [, boot, namespace, clock, start] = saved;
  const [, actualBoot, actualNamespace, actualClock, actualStart] = actual;
  // A clock-namespace change alone is not evidence that the process changed.
  return (
    boot !== actualBoot ||
    namespace !== actualNamespace ||
    (clock === actualClock && start !== actualStart)
  );
}
