import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import {
  isLinuxProcessReplaced,
  isPreviousAndroidBoot,
  readLinuxProcess,
} from "../../shared/linux-process.ts";
import { brokerPackageVersion, isBrokerVersion } from "./version.ts";
import { errorMessage, hasErrorCode } from "../../shared/unknown.ts";
import {
  closeSync,
  fstatSync,
  futimesSync,
  lstatSync,
  linkSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import {
  isChildProcessReplaced,
  isChildProcessZombie,
  observeChildProcessReplaced,
  observeChildProcessStatus,
  readChildProcessIdentity,
  readChildProcessStatus,
  readProcessClock,
} from "../../shared/post-exit-stdio-guard.ts";

export function brokerPidRecord(): string {
  const identity = readChildProcessIdentity(process.pid);
  const clock = readProcessClock();
  return `${process.pid}\n${identity !== undefined ? `${identity}\n` : ""}${
    clock === undefined ? "" : `clock ${clock.boot} ${clock.namespace} ${clock.at}\n`
  }version ${brokerPackageVersion()}\n`;
}

function parseBrokerPid(line: string): number | undefined {
  const pid = Number(line);
  return /^[1-9]\d*$/.test(line) && Number.isSafeInteger(pid) ? pid : undefined;
}

export function isBrokerPidReused(pid: number, record: string, published?: number): boolean {
  const separator = record.indexOf("\n");
  return (
    separator >= 0 &&
    parseBrokerPid(record.slice(0, separator)) === pid &&
    isBrokerProcessReplaced(pid, record.slice(separator + 1), published)
  );
}

/** Publication is the observed file mtime, not an untrusted wall-clock field in the record. */
export function isBrokerProcessReplaced(pid: number, record: string, published?: number): boolean {
  if (process.platform === "linux") {
    return linuxRecordReplaced(pid, record, readLinuxProcess(pid));
  }
  const { identity, clock } = decodeBrokerProcess(record);
  return isChildProcessReplaced(pid, identity, published, clock);
}

function linuxRecordReplaced(
  pid: number,
  record: string,
  current: ReturnType<typeof readLinuxProcess>,
): boolean {
  const [identity = "", next = "", ...remaining] = record.trim().split("\n");
  // Unknown multiline formats do not establish a comparable Linux birth.
  return (
    current !== undefined &&
    remaining.length === 0 &&
    (next === "" || next.startsWith("version ")) &&
    isLinuxProcessReplaced(pid, identity, current)
  );
}

function parseClock(savedClock: string | undefined) {
  const matched = /^clock ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) (time:\[\d+\]) (\d+)$/.exec(
    savedClock ?? "",
  );
  const [, boot, namespace, at] = matched ?? [];
  return boot !== undefined && namespace !== undefined && at !== undefined
    ? { boot, namespace, at }
    : undefined;
}

const VERSION_LINE = /^version (\S+)$/;

function decodeBrokerProcess(payload: string) {
  const lines = payload.replace(/\n$/, "").split("\n");
  const [first = ""] = lines;
  const clockOnly = /^clock\b/.test(first);
  const clockIndex = clockOnly ? 0 : 1;
  const trailer = lines[clockIndex + 1];
  // A birth is optional, with a PGID at the end when present. Older writers omitted the version.
  const clockLayout =
    lines.length <= clockIndex + 2 &&
    (clockOnly || (!/^version\b/.test(first) && /(?:^| )[1-9]\d*$/.test(first))) &&
    (trailer === undefined || VERSION_LINE.test(trailer));
  const versions = lines.filter((line) => /^version\b/.test(line));
  return {
    identity: clockOnly ? "" : first,
    clock: clockLayout ? parseClock(lines[clockIndex]) : undefined,
    version: versions.length === 1 ? VERSION_LINE.exec(versions[0] ?? "")?.[1] : undefined,
  };
}

export function isBrokerFromPreviousBoot(payload: string): boolean {
  return (
    process.platform === "android" &&
    isPreviousAndroidBoot(decodeBrokerProcess(payload).clock?.boot)
  );
}

type BrokerOwner =
  | { readonly kind: "absent" }
  | {
      readonly kind: "live";
      readonly pid: number;
      readonly identity: string;
      readonly published: number;
      readonly clock: ReturnType<typeof parseClock>;
      readonly hasNativeIdentity: boolean;
      readonly version: string;
    }
  | { readonly kind: "uncertain"; readonly reason: string };

interface BrokerRecord {
  readonly kind: "record";
  readonly pid: number;
  readonly payload: string;
  readonly published: number;
  readonly evidence: ReturnType<typeof decodeBrokerProcess>;
}

function readPidFile(path: string): { raw: string; published: number } {
  const fd = openSync(path, "r");
  try {
    return { raw: readFileSync(fd, "utf8"), published: fstatSync(fd).mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function brokerOwnerRecord(pidPath: string): Exclude<BrokerOwner, { kind: "live" }> | BrokerRecord {
  let raw: string;
  let published: number;
  try {
    ({ raw, published } = readPidFile(pidPath));
  } catch (error) {
    return hasErrorCode(error, "ENOENT")
      ? { kind: "absent" }
      : { kind: "uncertain", reason: `Cannot read broker PID record: ${errorMessage(error)}` };
  }
  const separator = raw.indexOf("\n");
  const pid = parseBrokerPid(separator < 0 ? raw.trim() : raw.slice(0, separator));
  if (pid === undefined) {
    return { kind: "uncertain", reason: "Broker PID record is invalid" };
  }
  const payload = separator < 0 ? "" : raw.slice(separator + 1);
  const evidence = decodeBrokerProcess(payload);
  if (isPreviousAndroidBoot(evidence.clock?.boot)) {
    return { kind: "absent" };
  }
  return probeFailure(pid) ?? { kind: "record", pid, payload, published, evidence };
}

function probeFailure(pid: number): Exclude<BrokerOwner, { kind: "live" }> | undefined {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (error) {
    return hasErrorCode(error, "ESRCH")
      ? { kind: "absent" }
      : { kind: "uncertain", reason: `Cannot establish broker PID ${pid}: ${errorMessage(error)}` };
  }
}

export function readBrokerOwner(pidPath: string): BrokerOwner {
  const record = brokerOwnerRecord(pidPath);
  if (record.kind !== "record") {
    return record;
  }
  const { pid, published, evidence } = record;
  if (process.platform === "linux") {
    return linuxBrokerOwner(record);
  }
  const status = readChildProcessStatus(pid);
  if (
    status?.zombie === true ||
    isChildProcessReplaced(pid, evidence.identity, published, evidence.clock)
  ) {
    return { kind: "absent" };
  }
  return liveOwner(record, status?.identity);
}

function linuxBrokerOwner(record: BrokerRecord): BrokerOwner {
  const { pid, payload } = record;
  const current = readLinuxProcess(pid);
  if (current?.zombie === true || linuxRecordReplaced(pid, payload, current)) {
    return { kind: "absent" };
  }
  return liveOwner(record, current?.identity);
}

export async function observeBrokerOwner(
  pidPath: string,
  signal?: AbortSignal,
): Promise<BrokerOwner> {
  signal?.throwIfAborted();
  const record = brokerOwnerRecord(pidPath);
  if (record.kind !== "record") {
    return record;
  }
  const { pid, published, evidence } = record;
  if (process.platform === "linux") {
    return linuxBrokerOwner(record);
  }
  const status = await observeChildProcessStatus(pid, signal);
  if (
    status?.zombie === true ||
    (await observeChildProcessReplaced(pid, evidence.identity, {
      mode: "require-monotonic-or-utc-proof",
      signal,
      published,
      clock: evidence.clock,
    }))
  ) {
    return { kind: "absent" };
  }
  return liveOwner(record, status?.identity);
}

function liveOwner(record: BrokerRecord, observed: string | undefined): BrokerOwner {
  const { pid, published, evidence } = record;
  // A zombie can pass the first probe, then be reaped during the native lookup.
  // Missing metadata alone cannot distinguish exit from an unreadable identity.
  const failure = probeFailure(pid);
  if (failure !== undefined) {
    return failure;
  }
  const { identity, clock, version } = evidence;
  if (!isBrokerVersion(version)) {
    return { kind: "uncertain", reason: "Invalid broker version record" };
  }
  return {
    kind: "live",
    pid,
    identity,
    published,
    clock,
    hasNativeIdentity: identity !== "" && observed === identity,
    version,
  };
}

/** Candidate paths are derived locally. No frame can nominate a rename source. */
export function candidatePaths(
  pidPath: string,
  pid: number,
): { socketPath: string; pidTempPath: string } {
  // Even a ten-digit PID fits the public broker.sock path budget.
  return { socketPath: join(dirname(pidPath), `c${pid}`), pidTempPath: `${pidPath}.${pid}.tmp` };
}

function exitedPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return isChildProcessZombie(pid);
  } catch (error) {
    return hasErrorCode(error, "ESRCH");
  }
}

function candidatePid(entry: Dirent): number {
  if (entry.isSocket()) {
    return Number(/^c?([1-9]\d*)$/.exec(entry.name)?.[1]);
  }
  return entry.isFile() ? Number(/^broker\.pid\.([1-9]\d*)\.tmp$/.exec(entry.name)?.[1]) : NaN;
}

/** Only the startup claim holder may reap a previous candidate's private files. */
export function reapCandidates(directory: string): void {
  const files = readdirSync(directory, { withFileTypes: true });
  const stale = new Map<number, boolean>();
  const paths = new Map<string, number>();
  for (const entry of files) {
    const file = join(directory, entry.name);
    const pid = candidatePid(entry);
    if (!Number.isSafeInteger(pid) || pid === process.pid) {
      continue;
    }
    if (entry.isFile()) {
      try {
        const { raw, published } = readPidFile(file);
        if (isBrokerPidReused(pid, raw, published)) {
          stale.set(pid, true);
        }
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
    }
    paths.set(file, pid);
  }
  for (const [file, pid] of paths) {
    const exited = stale.get(pid) ?? exitedPid(pid);
    stale.set(pid, exited);
    if (exited) {
      rmSync(file, { force: true });
    }
  }
}

function ownsEndpoint(path: string, owned: BigIntStats): boolean {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return current?.dev === owned.dev && current.ino === owned.ino;
}

function switchEndpoint(candidate: string, current: string, backup: string): void {
  if (process.platform !== "android") {
    linkSync(current, backup);
    renameSync(candidate, current);
    return;
  }
  // Termux denies hard links, even for our own sockets. Stage the candidate at
  // the incumbent's private path so an atomic exchange leaves the old inode there.
  if (lstatSync(backup, { throwIfNoEntry: false })) {
    throw new Error("Broker rollback path already exists");
  }
  const staged = lstatSync(candidate, { bigint: true });
  renameSync(candidate, backup);
  try {
    execFileSync(join(dirname(process.execPath), "mv"), [
      "--exchange",
      "--no-copy",
      "-T",
      "--",
      backup,
      current,
    ]);
  } catch (error) {
    // If mv exited after exchanging, leave the incumbent's backup for rollback.
    if (ownsEndpoint(backup, staged)) {
      renameSync(backup, candidate);
    }
    throw error;
  }
}

function publishEndpoint(
  privatePath: string,
  current: string,
  owned: BigIntStats,
  staged?: string,
): void {
  if (staged !== undefined && ownsEndpoint(staged, owned)) {
    // An orphaned mv may still exchange staged and current. Taking its operand
    // back first either prevents the exchange or captures the dead owner's inode.
    renameSync(staged, privatePath);
    if (ownsEndpoint(current, owned)) {
      unlinkSync(privatePath);
      return;
    }
  } else if (ownsEndpoint(current, owned)) {
    return;
  }
  if (!ownsEndpoint(privatePath, owned)) {
    throw new Error("Broker lost its staged endpoint");
  }
  renameSync(privatePath, current);
}

/** Retains both inode identities across rename, including loss of the commit acknowledgement. */
export class BrokerPublication {
  private readonly pidPath: string;
  readonly socketPath: string;
  private readonly boundPath: string;
  private readonly identity: BigIntStats;
  private readonly temp: string;
  private readonly pidFd: number;
  private readonly pidIdentity: BigIntStats;
  private readonly refresh?: NodeJS.Timeout;

  constructor(pidPath: string, socketPath: string, boundPath: string) {
    this.pidPath = pidPath;
    this.socketPath = socketPath;
    this.boundPath = boundPath;
    this.identity = lstatSync(boundPath, { bigint: true });
    this.temp = candidatePaths(pidPath, process.pid).pidTempPath;
    const { fd, identity, published } = this.stagePid();
    this.pidFd = fd;
    this.pidIdentity = identity;
    try {
      if (process.platform === "darwin") {
        // tmp_cleaner requires old atime, mtime AND ctime. Refresh access on our own
        // descriptor (the path can change owners), preserving mtime for PID reuse checks.
        this.refresh = setInterval(
          () => {
            try {
              futimesSync(fd, new Date(), published / 1000);
            } catch (error) {
              console.error(`Could not refresh broker PID file: ${errorMessage(error)}`);
            }
          },
          12 * 60 * 60 * 1000,
        ).unref();
      }
    } catch (error) {
      this.remove();
      throw error;
    }
  }

  private stagePid() {
    const fd = openSync(this.temp, "wx", 0o600);
    try {
      writeFileSync(fd, brokerPidRecord());
      return {
        fd,
        identity: fstatSync(fd, { bigint: true }),
        published: fstatSync(fd).mtimeMs,
      };
    } catch (error) {
      try {
        unlinkSync(this.temp);
      } finally {
        closeSync(fd);
      }
      throw error;
    }
  }

  isSocketPublished(): boolean {
    return ownsEndpoint(this.socketPath, this.identity);
  }

  isPublished(): boolean {
    return this.isSocketPublished() && ownsEndpoint(this.pidPath, this.pidIdentity);
  }

  /** Also finishes an interrupted incumbent commit while this process still owns the claim. */
  publish(previousPid?: number): void {
    const staged =
      process.platform === "android" && previousPid !== undefined
        ? candidatePaths(this.pidPath, previousPid)
        : undefined;
    publishEndpoint(this.boundPath, this.socketPath, this.identity, staged?.socketPath);
    publishEndpoint(this.temp, this.pidPath, this.pidIdentity, staged?.pidTempPath);
  }

  /** Keep the incumbent listener reachable for rollback until the candidate acknowledges. */
  switchListener(pid: number, version: string): void {
    const { socketPath } = this.upgradeCandidate(pid, version);
    if (!lstatSync(socketPath).isSocket()) {
      throw new Error("Broker upgrade candidate changed");
    }
    switchEndpoint(socketPath, this.socketPath, this.boundPath);
  }

  rollback(): void {
    // Restore the PID file before the socket (LIFO inverse of switchListener -> commit)
    // so a concurrent starter never observes a dead candidate PID alongside the restored live socket.
    restoreEndpoint(this.temp, this.pidPath, this.pidIdentity);
    restoreEndpoint(this.boundPath, this.socketPath, this.identity);
  }

  commit(pid: number, version: string): void {
    const { pidTempPath } = this.upgradeCandidate(pid, version);
    switchEndpoint(pidTempPath, this.pidPath, this.temp);
  }

  private upgradeCandidate(pid: number, version: string) {
    const candidate = candidatePaths(this.pidPath, pid);
    const owner = readBrokerOwner(candidate.pidTempPath);
    if (
      owner.kind !== "live" ||
      !owner.hasNativeIdentity ||
      owner.pid !== pid ||
      owner.version !== version
    ) {
      throw new Error("Broker upgrade candidate changed");
    }
    return candidate;
  }

  remove(): void {
    try {
      clearInterval(this.refresh);
      removeEndpoint(this.socketPath, this.identity);
      removeEndpoint(this.boundPath, this.identity);
      removeEndpoint(this.pidPath, this.pidIdentity);
      removeEndpoint(this.temp, this.pidIdentity);
    } finally {
      closeSync(this.pidFd);
    }
  }
}

function restoreEndpoint(backup: string, file: string, owned: BigIntStats): void {
  if (ownsEndpoint(backup, owned)) {
    if (ownsEndpoint(file, owned)) {
      unlinkSync(backup);
    } else {
      renameSync(backup, file);
    }
  }
}

function removeEndpoint(file: string, owned: BigIntStats): void {
  try {
    if (ownsEndpoint(file, owned)) {
      unlinkSync(file);
    }
  } catch {
    // A missing or unreadable endpoint is not ours to remove.
  }
}
