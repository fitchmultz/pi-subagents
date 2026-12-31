import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import {
  isLinuxBirth,
  isLinuxProcessReplaced,
  isPreviousAndroidBoot,
  readBootId,
  readLinuxProcess,
  readTimeNamespace,
} from "./linux-process.ts";
import { hasErrorCode } from "./unknown.ts";

const BIRTH_FIELDS = ["lstart=", "pgid="];

// macOS ships /bin/ps; resolving "ps" through PATH can spawn once per missing entry.
const PS_COMMAND = process.platform === "darwin" ? "/bin/ps" : "ps";

interface AgentProcessExit {
  readonly pid?: number | undefined;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly at: number;
}

interface ChildWithPipedStdio {
  readonly stdout: ChildProcess["stdout"];
  readonly stderr: ChildProcess["stderr"];
  readonly on: ChildProcess["on"];
  readonly off: ChildProcess["off"];
}

interface ChildWithKill {
  readonly pid?: number | undefined;
  readonly kill: (signal?: NodeJS.Signals | number) => boolean;
}

interface ProcessClock {
  readonly boot: string;
  readonly namespace: string;
  readonly at: string;
}

/** Capture only a real, cross-process clock context; unavailable context proves nothing. */
export function readProcessClock(): ProcessClock | undefined {
  if (process.platform !== "android") {
    return undefined;
  }
  const boot = readBootId();
  const namespace = readTimeNamespace();
  const at = process.hrtime.bigint();
  return boot !== undefined && namespace !== undefined && at > 0n
    ? { boot, namespace, at: at.toString() }
    : undefined;
}

let selfBirth: { readonly pid: number; readonly identity: string | undefined } | undefined;

/** Capture the detached group leader's birth identity; Pi may replace its command-line title. */
export function readChildProcessIdentity(pid: number, requireGroup?: "leader"): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (process.platform === "linux") {
    const current = readLinuxProcess(pid);
    return requireGroup === "leader" && current?.pgid !== pid ? undefined : current?.identity;
  }
  if (pid !== process.pid) {
    return groupLeader(pid, readPsFields(pid, BIRTH_FIELDS));
  }
  return readSelfBirth(pid);
}

function readSelfBirth(pid: number): string | undefined {
  if (selfBirth?.pid !== pid) {
    const birth = readPsFields(pid, BIRTH_FIELDS);
    if (birth === undefined) {
      return undefined;
    }
    selfBirth = { pid, identity: groupLeader(pid, birth) };
  }
  return selfBirth.identity;
}

const STATUS_FIELDS = ["state=", ...BIRTH_FIELDS];

interface ProcessStatus {
  readonly zombie?: boolean | undefined;
  readonly identity?: string | undefined;
}

function isZombieState(state: string | undefined): boolean {
  return state?.startsWith("Z") === true;
}

function psStatus(pid: number, output: string | undefined): ProcessStatus | undefined {
  if (output === undefined || output === "") {
    return undefined;
  }
  const separator = output.indexOf(" ");
  return {
    zombie: isZombieState(output),
    identity: separator < 0 ? undefined : groupLeader(pid, output.slice(separator + 1)),
  };
}

export function readChildProcessStatus(pid: number): ProcessStatus | undefined {
  return process.platform === "linux"
    ? readLinuxProcess(pid)
    : psStatus(pid, readPsFields(pid, STATUS_FIELDS));
}

export async function observeChildProcessStatus(
  pid: number,
  signal?: AbortSignal,
): Promise<ProcessStatus | undefined> {
  return process.platform === "linux"
    ? readLinuxProcess(pid)
    : psStatus(pid, await observePsFields(pid, STATUS_FIELDS, signal));
}

/** True only when the OS reports an exited, unreaped zombie/dead process. */
export function isChildProcessZombie(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  if (process.platform === "linux") {
    return readLinuxProcess(pid)?.zombie === true;
  }
  return isZombieState(readPsFields(pid, ["state="]));
}

function groupLeader(pid: number, birth: string | undefined): string | undefined {
  return Number(birth?.split(" ").at(-1)) === pid ? birth : undefined;
}

function psArguments(pid: number | string, fields: readonly string[]): string[] {
  return ["-p", String(pid), ...fields.flatMap((field) => ["-o", field])];
}

function psOptions(zone: string | undefined) {
  const env = { ...process.env, LC_ALL: "C", ...(zone === undefined ? {} : { TZ: zone }) };
  return { encoding: "utf8" as const, timeout: 1000, env };
}

function readPsFields(pid: number, fields: readonly string[], zone?: string): string | undefined {
  if (process.platform === "win32") {
    return undefined;
  }
  try {
    return execFileSync(PS_COMMAND, psArguments(pid, fields), {
      ...psOptions(zone),
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .replace(/\s+/g, " ");
  } catch {
    return undefined;
  }
}

async function observePsRows(
  pid: number | string,
  fields: readonly string[],
  signal?: AbortSignal,
  zone?: string,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (process.platform === "win32") {
    return undefined;
  }
  const result = await new Promise<string | undefined>((resolve) => {
    execFile(
      PS_COMMAND,
      psArguments(pid, fields),
      { ...psOptions(zone), signal },
      (error, stdout) => {
        resolve(error ? undefined : stdout);
      },
    );
  });
  signal?.throwIfAborted();
  return result;
}

/** Nonblocking `readPsFields`; a failed run likewise observes nothing. */
async function observePsFields(
  pid: number,
  fields: readonly string[],
  signal?: AbortSignal,
  zone?: string,
): Promise<string | undefined> {
  return (await observePsRows(pid, fields, signal, zone))?.trim().replace(/\s+/g, " ");
}

// C-locale ps lstart (whole-second birth, in the reader's zone), then the process group.
const PS_IDENTITY = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) \d+$/;
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";

/** Only formats the local shell registrar can publish are eligible for removal. */
export function isShellBirth(pid: number, identity: string): boolean {
  if (process.platform === "win32") {
    return false;
  }
  return process.platform === "linux"
    ? isLinuxBirth(identity)
    : PS_IDENTITY.test(identity) && groupLeader(pid, identity) !== undefined;
}

/** Parses a birth observed with TZ=UTC0. */
function utcBirth(birth: string | undefined): number {
  const [, month = "", day, hours, minutes, seconds, year] = PS_IDENTITY.exec(birth ?? "") ?? [];
  const index = MONTHS.indexOf(month);
  // Unreadable or malformed observations yield NaN, which never proves a later birth.
  return month.length === 3 && index % 3 === 0
    ? Date.UTC(
        Number(year),
        index / 3,
        Number(day),
        Number(hours),
        Number(minutes),
        Number(seconds),
      )
    : Number.NaN;
}

/** Compare a fresh UTC birth against a bound published by the original owner. */
export function darwinBirthAtPublication(
  pid: number,
  published: number | undefined,
): "before" | "after" | "unknown" {
  if (published === undefined) {
    return "unknown";
  }
  const birth = utcBirth(readPsFields(pid, BIRTH_FIELDS, "UTC0"));
  if (!Number.isFinite(birth)) {
    return "unknown";
  }
  return birth > published ? "after" : "before";
}

function sameClock(left: ProcessClock, right: ProcessClock): boolean {
  return left.boot === right.boot && left.namespace === right.namespace;
}

/** Android's elapsed age bounds birth in the saved monotonic clock, never wall time. */
function clockBound(clock: ProcessClock | undefined) {
  const before = readProcessClock();
  return clock !== undefined && before !== undefined && sameClock(clock, before)
    ? { clock, before }
    : undefined;
}

/** `elapsed` is observed after the bound's `before` read; the closing clock read follows both. */
function bornAfter(
  { clock, before }: { clock: ProcessClock; before: ProcessClock },
  elapsed = "",
): boolean {
  const after = readProcessClock();
  if (after === undefined || !sameClock(before, after) || !/^\d+$/.test(elapsed)) {
    return false;
  }
  // Include displayed-second and native tick uncertainty. BOOTTIME age includes suspend,
  // unlike hrtime's MONOTONIC clock, so suspend only moves this lower bound earlier.
  const birth = BigInt(before.at) - (BigInt(elapsed) + 2n) * 1_000_000_000n;
  return BigInt(after.at) >= BigInt(before.at) && birth > BigInt(clock.at);
}

/**
 * True only when an owner-published record cannot name the current process at the PID.
 * Darwin identities are unzoned local times, so they are never compared across zones; only a
 * UTC-observed birth strictly after the record's publication proves replacement. Android uses
 * a different boot UUID or a conservative elapsed-age bound in the same monotonic clock.
 */
export function isChildProcessReplaced(
  pid: number,
  recorded: string,
  published?: number,
  clock?: ProcessClock,
): boolean {
  if (process.platform === "linux") {
    return isLinuxProcessReplaced(pid, recorded);
  }
  if (isPreviousAndroidBoot(clock?.boot)) {
    return true;
  }
  if (!PS_IDENTITY.test(recorded)) {
    return false;
  }
  if (process.platform === "android") {
    const bound = clockBound(clock);
    return bound !== undefined && bornAfter(bound, readPsFields(pid, ["etimes="]));
  }
  return darwinBirthAtPublication(pid, published) === "after";
}

/** One process-table snapshot for a roster. Missing rows never prove an exit. */
export async function observeProcessExits(
  claims: readonly {
    readonly pid: number;
    readonly identity: string;
    readonly published: number | undefined;
    readonly clock?: ProcessClock | undefined;
  }[],
): Promise<boolean[]> {
  if (process.platform === "linux") {
    return claims.map(({ pid, identity }) => {
      const current = readLinuxProcess(pid);
      return (
        current?.zombie === true ||
        (identity !== "unverified" &&
          current !== undefined &&
          isLinuxProcessReplaced(pid, identity, current))
      );
    });
  }
  const android = process.platform === "android";
  const pids = new Set<number>();
  const bounds = claims.map(({ pid, clock }) => {
    if (isPreviousAndroidBoot(clock?.boot)) {
      return "previous-boot" as const;
    }
    pids.add(pid);
    return android ? clockBound(clock) : undefined;
  });
  const rows = new Map<number, { readonly zombie: boolean; readonly fields: string }>();
  if (pids.size > 0) {
    const output = await observePsRows(
      [...pids].join(","),
      ["pid=", "state=", ...(android ? ["etimes="] : BIRTH_FIELDS)],
      undefined,
      "UTC0",
    );
    for (const line of output?.split("\n") ?? []) {
      const trimmed = line.trim();
      if (trimmed === "") {
        continue;
      }
      const [pid, state = "", ...fields] = trimmed.split(/\s+/u);
      const parsed = Number(pid);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        continue;
      }
      rows.set(parsed, { zombie: isZombieState(state), fields: fields.join(" ") });
    }
  }
  return claims.map(({ pid, identity, published }, index) => {
    const bound = bounds[index];
    if (bound === "previous-boot") {
      return true;
    }
    const row = rows.get(pid);
    if (row === undefined) {
      return false;
    }
    if (row.zombie) {
      return true;
    }
    if (!PS_IDENTITY.test(identity)) {
      return false;
    }
    return android
      ? bound !== undefined && bornAfter(bound, row.fields)
      : published !== undefined && utcBirth(row.fields) > published;
  });
}

export type ProcessReplacementProofMode =
  | "allow-local-birth-match"
  | "require-monotonic-or-utc-proof";

export interface ObserveProcessReplacementOptions {
  /**
   * - `"allow-local-birth-match"`: after excluding a prior boot, skips birth-time checks when
   *   the local `lstart` birth string matches `recorded`.
   * - `"require-monotonic-or-utc-proof"`: required when local `lstart` equality cannot rule out
   *   PID reuse (for example, broker PID files across a DST fallback repeated hour).
   */
  readonly mode: ProcessReplacementProofMode;
  readonly signal?: AbortSignal | undefined;
  readonly published?: number | undefined;
  readonly clock?: ProcessClock | undefined;
}

/**
 * Nonblocking replacement check with an explicit proof mode so callers cannot silently bypass
 * DST-safe UTC or Android monotonic verification. Signals still need the fresh synchronous proof.
 */
export async function observeChildProcessReplaced(
  pid: number,
  recorded: string,
  options: ObserveProcessReplacementOptions,
): Promise<boolean> {
  if (process.platform === "linux") {
    if (options.mode === "allow-local-birth-match") {
      const current = readLinuxProcess(pid);
      if (current === undefined || current.identity === recorded) {
        return false;
      }
      return isLinuxProcessReplaced(pid, recorded, current);
    }
    return isLinuxProcessReplaced(pid, recorded);
  }
  if (isPreviousAndroidBoot(options.clock?.boot)) {
    options.signal?.throwIfAborted();
    return true;
  }
  if (!PS_IDENTITY.test(recorded)) {
    return false;
  }
  if (
    options.mode === "allow-local-birth-match" &&
    groupLeader(pid, await observePsFields(pid, BIRTH_FIELDS, options.signal)) === recorded
  ) {
    return false;
  }
  if (process.platform === "android") {
    const bound = clockBound(options.clock);
    return (
      bound !== undefined &&
      bornAfter(bound, await observePsFields(pid, ["etimes="], options.signal))
    );
  }
  if (options.published === undefined) {
    return false;
  }
  return (
    utcBirth(await observePsFields(pid, BIRTH_FIELDS, options.signal, "UTC0")) > options.published
  );
}

function trySignalChild(child: ChildWithKill, signal: NodeJS.Signals): boolean {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

export function isChildTreeAlive(child: ChildWithKill): boolean {
  const { pid } = child;
  if (process.platform !== "win32" && pid !== undefined && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if (hasErrorCode(error, "EPERM")) {
        return true;
      }
    }
  }
  try {
    return child.kill(0);
  } catch {
    return false;
  }
}

/** Signal the detached child's POSIX process group, or the child directly. */
export function trySignalChildTree(child: ChildWithKill, signal: NodeJS.Signals): boolean {
  const { pid } = child;
  if (process.platform !== "win32" && pid !== undefined && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // Fall back when the child is not a process-group leader.
    }
  }
  return trySignalChild(child, signal);
}

/** Process-group settlement, cancellation, and descendant cleanup have one owner. */
interface ChildProcessLifecycle {
  readonly terminate: () => void;
  readonly stopping: boolean;
  readonly agentProcessExit: AgentProcessExit | undefined;
  readonly settledCleanup: boolean;
  readonly observeEvent: (type: string | undefined) => void;
}
function activityEvent(type: string | undefined): boolean {
  return (
    type === "agent_start" ||
    type === "turn_start" ||
    type?.startsWith("message_") === true ||
    type?.startsWith("tool_execution_") === true
  );
}
class OwnedChildLifecycle implements ChildProcessLifecycle {
  private phase:
    | { readonly kind: "monitoring" }
    | { readonly kind: "settlement-delay"; readonly timer: NodeJS.Timeout }
    | { readonly kind: "terminating"; readonly escalation: NodeJS.Timeout | undefined }
    | { readonly kind: "closed"; readonly stopping: boolean } = { kind: "monitoring" };
  private settlementSignalAccepted = false;
  private exit?: AgentProcessExit;
  private readonly child: ChildWithPipedStdio & ChildWithKill;
  private readonly clearStdioGuard: () => void;
  constructor(child: ChildWithPipedStdio & ChildWithKill) {
    this.child = child;
    this.clearStdioGuard = attachPostExitStdioGuard(child);
    child.on("exit", (code, signal) => {
      this.exit = { pid: child.pid, code, signal, at: Date.now() };
      this.clearTimers();
      // The leader may exit before resistant descendants release inherited stdio.
      trySignalChildTree(child, "SIGKILL");
    });
    child.on("close", () => {
      this.dispose();
    });
    child.on("error", () => {
      this.dispose();
    });
  }
  private clearDrain(): void {
    if (this.phase.kind === "settlement-delay") {
      clearTimeout(this.phase.timer);
      this.phase = { kind: "monitoring" };
    }
  }
  private clearTimers(): void {
    this.clearDrain();
    if (this.phase.kind === "terminating") {
      clearTimeout(this.phase.escalation);
      this.phase = { kind: "terminating", escalation: undefined };
    }
  }
  private signalTree(): boolean {
    const escalation = setTimeout(() => {
      if (isChildTreeAlive(this.child)) {
        trySignalChildTree(this.child, "SIGKILL");
      }
    }, 3000);
    escalation.unref();
    this.phase = { kind: "terminating", escalation };
    // Pi print mode uses SIGTERM to dispose its own detached tool processes.
    return trySignalChildTree(this.child, "SIGTERM");
  }
  readonly terminate = (): void => {
    // Cancellation overrides pending or already-started successful settlement cleanup.
    this.settlementSignalAccepted = false;
    this.clearDrain();
    if (this.phase.kind === "monitoring" && this.exit === undefined) {
      this.signalTree();
    }
  };
  private dispose(): void {
    this.clearTimers();
    this.phase = { kind: "closed", stopping: this.stopping };
    this.clearStdioGuard();
  }
  get stopping(): boolean {
    return (
      this.phase.kind === "terminating" || (this.phase.kind === "closed" && this.phase.stopping)
    );
  }
  get agentProcessExit(): AgentProcessExit | undefined {
    return this.exit;
  }
  get settledCleanup(): boolean {
    return this.settlementSignalAccepted;
  }
  readonly observeEvent = (type: string | undefined): void => {
    if (
      this.phase.kind === "closed" ||
      this.exit !== undefined ||
      this.phase.kind === "terminating"
    ) {
      return;
    }
    if (type === "agent_settled") {
      if (this.phase.kind === "settlement-delay") {
        return;
      }
      const timer = setTimeout(() => {
        this.settlementSignalAccepted = this.signalTree();
      }, 1000);
      timer.unref();
      this.phase = { kind: "settlement-delay", timer };
    } else if (activityEvent(type)) {
      this.clearDrain();
    }
  };
}
/** One lifetime for the owned process group, including descendants holding its pipes open. */
export function attachChildProcessLifecycle(
  child: ChildWithPipedStdio & ChildWithKill,
): ChildProcessLifecycle {
  return new OwnedChildLifecycle(child);
}

function pipeEnded(pipe: ChildProcess["stdout"]): boolean {
  return pipe === null || pipe.destroyed || pipe.readableEnded;
}

function attachPostExitStdioGuard(child: ChildWithPipedStdio): () => void {
  let state:
    | { readonly kind: "waiting" }
    | { readonly kind: "draining"; idle: NodeJS.Timeout | undefined; readonly hard: NodeJS.Timeout }
    | { readonly kind: "closed" } = { kind: "waiting" };
  let stdoutEnded = pipeEnded(child.stdout);
  let stderrEnded = pipeEnded(child.stderr);

  const destroyUnendedStdio = () => {
    if (state.kind !== "draining") {
      return;
    }
    if (!stdoutEnded) {
      try {
        child.stdout?.destroy();
      } catch {
        // The process has exited; failed pipe destruction must not prevent other cleanup.
      }
    }
    if (!stderrEnded) {
      try {
        child.stderr?.destroy();
      } catch {
        // The process has exited; failed pipe destruction must not prevent other cleanup.
      }
    }
    cleanup();
  };

  const armIdleTimer = () => {
    if (state.kind !== "draining") {
      return;
    }
    clearTimeout(state.idle);
    state.idle = setTimeout(destroyUnendedStdio, 2000);
    state.idle.unref();
  };
  const stdoutEnd = () => {
    stdoutEnded = true;
    if (stderrEnded) {
      cleanup();
    }
  };
  const stderrEnd = () => {
    stderrEnded = true;
    if (stdoutEnded) {
      cleanup();
    }
  };
  const exited = () => {
    if (state.kind !== "waiting") {
      return;
    }
    stdoutEnded ||= pipeEnded(child.stdout);
    stderrEnded ||= pipeEnded(child.stderr);
    if (stdoutEnded && stderrEnded) {
      cleanup();
      return;
    }
    const hard = setTimeout(destroyUnendedStdio, 8000);
    hard.unref();
    state = { kind: "draining", idle: undefined, hard };
    if (!stdoutEnded) {
      child.stdout?.on("data", armIdleTimer);
    }
    if (!stderrEnded) {
      child.stderr?.on("data", armIdleTimer);
    }
    armIdleTimer();
  };
  function cleanup(): void {
    if (state.kind === "draining") {
      clearTimeout(state.idle);
      clearTimeout(state.hard);
    }
    state = { kind: "closed" };
    child.stdout?.off("data", armIdleTimer);
    child.stderr?.off("data", armIdleTimer);
    child.stdout?.off("end", stdoutEnd);
    child.stderr?.off("end", stderrEnd);
    child.off("exit", exited);
    child.off("close", cleanup);
    child.off("error", cleanup);
  }
  if (!stdoutEnded) {
    child.stdout?.on("end", stdoutEnd);
  }
  if (!stderrEnded) {
    child.stderr?.on("end", stderrEnd);
  }
  child.on("exit", exited);
  child.on("close", cleanup);
  child.on("error", cleanup);
  return cleanup;
}
