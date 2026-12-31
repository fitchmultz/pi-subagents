import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { trySignalChildTree } from "../shared/post-exit-stdio-guard.ts";
import { SendError, sendPacket } from "./broker/client-send.ts";
import { createMessageReader, MAX_FRAME_SIZE_BYTES, writeFrame } from "./broker/framing.ts";
import { isLastMessageResult } from "./broker/last.ts";
import { BROKER_SOCKET_NAME, MAX_UNIX_SOCKET_PATH_BYTES } from "./broker/paths.ts";
import { intercomConfigPath, type IntercomConfig } from "./config.ts";
import { resolveListedTarget } from "./connected-target.ts";
import { BoundedLineBuffer } from "./harness/line-buffer.ts";
import type {
  RemoteBatch,
  RemoteBatchItem,
  RemoteLast,
  RemoteMessage,
  RemoteRequest,
} from "./remote-protocol.ts";
import { shellQuote } from "./shell-quote.ts";
import { RecoveryError } from "./tool-results.ts";
import type { IntercomTransport } from "./transport.ts";
import {
  normalizeSessionInfo,
  type LastMessageQuery,
  type LastMessageResult,
  type SendResult,
  type SessionInfo,
} from "./types.ts";
import { errorMessage, finiteNumber, isRecord, isUnknownArray, safeLabel } from "./validation.ts";

const NOT_INSTALLED = 44;
const CLI_PATHS = ["git/github.com/fitchmultz", "npm/node_modules/@fitchmultz"].map(
  (root) => `~/.pi/agent/${root}/pi-subagents/dist/pi-intercom/remote-cli.js`,
);
// `echo` answers before stdin is written, proving whether a silent connection ever received the request.
const REMOTE_COMMAND = [
  "echo",
  ...CLI_PATHS.map((cli) => `test -f ${cli} && exec node ${cli}`),
  `exit ${NOT_INSTALLED}`,
].join("; ");
// The SSH shell can't know Node's platform. Check both the Unix and Android
// defaults. Leave ambiguous or invalid paths and ownership checks to the CLI.
function readCommand(publish: boolean): string {
  const missing = publish
    ? "exit 0"
    : `printf '{"version":1,"now":%s000,"sessions":[]}\\n' "\${EPOCHSECONDS:-$(date +%s)}"; exit 0`;
  const script = [
    ...(publish ? [] : ["echo"]),
    `for cli in ${CLI_PATHS.join(" ")}; do test -f "$cli" && break; done`,
    `test -f "$cli" || exit ${NOT_INSTALLED}`,
    // An old request/reply CLI reads until EOF. Never give it a live stream.
    ...(publish
      ? [`cli="\${cli%/*}/publish-leads.js"`, `test -f "$cli" || exit ${NOT_INSTALLED}`]
      : []),
    `if [ "\${PI_INTERCOM_RUNTIME_DIR+x}" ]; then sock="\${PI_INTERCOM_RUNTIME_DIR:+$PI_INTERCOM_RUNTIME_DIR/${BROKER_SOCKET_NAME}}"`,
    `else suffix="pi-intercom-\${UID:-$(id -u)}/${BROKER_SOCKET_NAME}"; sock="/tmp/$suffix"`,
    `for root in "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}" "\${PREFIX:+$PREFIX/tmp}"; do if [ -n "$root" ] && [ -S "$root/$suffix" ]; then sock="$root/$suffix"; break; fi; done; fi`,
    // tcsh expands ![ as history even inside a single-quoted command.
    `case "$sock" in */../*|*[[:cntrl:]]*) ;; /*) if [ "\${#sock}" -le ${MAX_UNIX_SOCKET_PATH_BYTES} ] && [ ! -S "$sock" ]; then ${missing}; fi ;; esac`,
    `exec node "$cli"`,
  ].join("; ");
  // SSH gives the command to the account's login shell, which need not be POSIX.
  return `exec sh -c ${shellQuote(script)}`;
}
// An auto-created ControlMaster retains its creator's keepalives after we exit.
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
// Lead probes and streams run on a private transport so they never pin a
// ControlPersist master or inherit periodic SSH keepalives.
const PRIVATE_SSH_OPTIONS = [
  ...SSH_OPTIONS,
  "-S",
  "none",
  "-o",
  "ControlMaster=no",
  "-o",
  "ServerAliveInterval=0",
  "-o",
  "TCPKeepAlive=no",
];
const DETACH_PRIVATE_SSH = process.platform !== "win32";
export const SSH_TIMEOUT_MS = 30_000;
export const PUBLISH_LIVENESS_STALE_MS = 60_000;
export const PUBLISH_PROBE_TIMEOUT_MS = 5000;

function privateSshStop(child: ChildProcess): () => void {
  if (!DETACH_PRIVATE_SSH) {
    return () => {
      child.kill();
    };
  }
  let stopping = false;
  return () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    stopping = true;
    // libuv can reap several children before delivering their exit callbacks.
    // Let those callbacks finish before using the leader's numeric group ID.
    setImmediate(() => {
      if (child.exitCode === null && child.signalCode === null) {
        trySignalChildTree(child, "SIGKILL");
      }
    });
  };
}

/** One stream per destination, only while there is work to publish. EOF withdraws
 * the snapshot even when the sending broker is killed without running cleanup. */
export function publishDeviceLeads(
  device: string,
  origin: string,
  onClose: (published: boolean, withdrawn: boolean) => void,
): {
  readonly closed: Promise<void>;
  readonly update: (frames: readonly string[]) => void;
  readonly withdraw: (frame: string) => void;
  readonly probe: () => void;
  readonly stop: () => void;
} {
  const ssh = spawn("ssh", [...PRIVATE_SSH_OPTIONS, device, readCommand(true)], {
    detached: DETACH_PRIVATE_SSH,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stopSsh = privateSshStop(ssh);
  const closed: PromiseWithResolvers<void> = Promise.withResolvers();
  let lastHeardAt: number | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let publishDeadlineAt: number | undefined;
  let pending: readonly string[] | undefined;
  let sent: readonly string[] = [];
  let withdrawing = false;
  function stop() {
    pending = undefined;
    clearTimeout(deadline);
    deadline = undefined;
    publishDeadlineAt = undefined;
    ssh.stdin.end();
    ssh.stdout.destroy();
    stopSsh();
  }
  function probe() {
    if (
      !withdrawing &&
      !deadline &&
      lastHeardAt !== undefined &&
      Date.now() - lastHeardAt >= PUBLISH_LIVENESS_STALE_MS
    ) {
      publishDeadlineAt ??= performance.now() + PUBLISH_PROBE_TIMEOUT_MS;
      deadline = setTimeout(stop, PUBLISH_PROBE_TIMEOUT_MS).unref();
      writeFrame(
        ssh.stdin,
        JSON.stringify({ type: "publish-leads", version: 1, origin, ping: true }),
      );
    }
  }
  function flush() {
    if (!pending || deadline) {
      return;
    }
    sent = pending;
    pending = undefined;
    publishDeadlineAt ??= performance.now() + SSH_TIMEOUT_MS;
    const remaining = Math.max(0, publishDeadlineAt - performance.now());
    const timeoutMs = withdrawing ? Math.min(PUBLISH_PROBE_TIMEOUT_MS, remaining) : remaining;
    deadline = setTimeout(stop, timeoutMs).unref();
    for (const frame of sent) {
      writeFrame(ssh.stdin, frame);
    }
  }
  ssh.on("error", stop);
  ssh.stdin.on("error", stop);
  ssh.stdout.on(
    "data",
    createMessageReader((message) => {
      if (isRecord(message) && message["type"] === "ping") {
        lastHeardAt = Date.now();
        writeFrame(
          ssh.stdin,
          JSON.stringify({ type: "publish-leads", version: 1, origin, pong: true }),
        );
        return;
      }
      if (!isRecord(message) || message["type"] !== "published") {
        stop();
        return;
      }
      lastHeardAt = Date.now();
      clearTimeout(deadline);
      deadline = undefined;
      publishDeadlineAt = undefined;
      if (pending) {
        flush();
      } else if (withdrawing) {
        stop();
      }
    }, stop),
  );
  ssh.once("close", () => {
    clearTimeout(deadline);
    closed.resolve();
    onClose(lastHeardAt !== undefined, withdrawing);
  });
  return {
    closed: closed.promise,
    update(frames: readonly string[]): void {
      const wasWithdrawing = withdrawing;
      withdrawing = false;
      if (wasWithdrawing && deadline) {
        clearTimeout(deadline);
        const remaining =
          publishDeadlineAt === undefined
            ? SSH_TIMEOUT_MS
            : Math.max(0, publishDeadlineAt - performance.now());
        deadline = setTimeout(stop, remaining).unref();
      }
      if (frames.length === sent.length && frames.every((frame, index) => frame === sent[index])) {
        pending = undefined;
        probe();
        return;
      }
      pending = frames;
      flush();
    },
    withdraw(frame: string): void {
      if (withdrawing) {
        return;
      }
      withdrawing = true;
      if (deadline) {
        clearTimeout(deadline);
        const remaining =
          publishDeadlineAt === undefined
            ? PUBLISH_PROBE_TIMEOUT_MS
            : Math.max(0, publishDeadlineAt - performance.now());
        deadline = setTimeout(stop, Math.min(PUBLISH_PROBE_TIMEOUT_MS, remaining)).unref();
      }
      pending = [frame];
      flush();
    },
    stop,
    probe,
  };
}
const SSH_FAILED = 255;
const NOT_RUN: ReadonlyMap<unknown, string> = new Map([
  [NOT_INSTALLED, "its pi-subagents has no cross-device command; update pi-subagents there"],
  [127, "node is not on the PATH of its SSH commands"],
]);
const CHECK_FIRST = "Check the recipient before retrying; it may still arrive.";

export type DeviceListing =
  | {
      readonly device: string;
      readonly sessions: readonly SessionInfo[];
      readonly now: number;
    }
  | { readonly device: string; readonly failure: string };

export interface DeviceTarget {
  readonly kind: "remote";
  readonly exact?: true;
  readonly origin: string;
  readonly device: string;
  readonly name: string;
}
export interface LocalDeviceTarget {
  readonly kind: "local";
  readonly name: string;
  readonly suffix: string;
}
type Sender = Readonly<Pick<IntercomTransport, "listSessions" | "sessionId">>;
type Options = Parameters<IntercomTransport["send"]>[1];
type RemoteSendResult = SendResult & { readonly recipient?: string };
export type DeviceAddress = Pick<DeviceTarget, "device" | "name" | "exact">;
interface DeviceMessage {
  readonly options: Options;
  readonly signal?: AbortSignal | undefined;
  readonly from?: Pick<SessionInfo, "id" | "name" | "cwd"> | undefined;
}
export type DeviceBatchResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

interface Exit {
  readonly error: ExecFileException | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly requested: boolean;
  readonly interruption: "timeout" | "cancelled" | undefined;
}
type Reply = Readonly<Record<string, unknown>>;
type SshOutput = Pick<Exit, "error" | "stdout" | "stderr">;

function stopSshRequest(child: ChildProcess, stop: () => void): void {
  stop();
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function startSshRequest(
  args: readonly string[],
  maxBuffer: number,
  privateTransport: boolean,
): {
  readonly child: ChildProcess;
  readonly output: Promise<SshOutput>;
  readonly stop: () => void;
} {
  const output = Promise.withResolvers<SshOutput>();
  if (!privateTransport || !DETACH_PRIVATE_SSH) {
    const child = execFile(
      "ssh",
      args,
      { encoding: "utf8", killSignal: "SIGKILL", maxBuffer },
      (error, stdout, stderr) => output.resolve({ error, stdout, stderr }),
    );
    const stop = () => {
      child.kill("SIGKILL");
    };
    return { child, output: output.promise, stop };
  }

  // execFile does not support detached. Only private transports own a group:
  // a normal ControlPersist connection can leave a shared proxy in the original group.
  const child = spawn("ssh", args, { detached: true, stdio: "pipe" });
  const stop = privateSshStop(child);
  const stdout = new BoundedLineBuffer(maxBuffer);
  const stderr = new BoundedLineBuffer(maxBuffer);
  let error: ExecFileException | null = null;
  child.on("error", (cause) => {
    error ??= cause;
  });
  for (const [stream, buffer] of [
    [child.stdout, stdout],
    [child.stderr, stderr],
  ] as const) {
    stream.on("data", (chunk: Buffer) => {
      if (!buffer.append(chunk)) {
        error ??= new Error("ssh output exceeded its limit");
        stopSshRequest(child, stop);
      }
    });
  }
  child.once("close", (code, signal) => {
    if (error === null && code !== 0) {
      error = new Error("ssh failed");
      if (code !== null) {
        error.code = code;
      }
      if (signal !== null) {
        error.signal = signal;
      }
    }
    output.resolve({ error, stdout: stdout.take() ?? "", stderr: stderr.take() ?? "" });
  });
  return { child, output: output.promise, stop };
}

async function run(
  device: string,
  request: RemoteRequest | RemoteBatch,
  signal?: AbortSignal,
  timeoutMs = SSH_TIMEOUT_MS,
): Promise<Exit> {
  if (signal?.aborted === true) {
    return { error: null, stdout: "", stderr: "", requested: false, interruption: "cancelled" };
  }
  let requested = false;
  let interruption: Exit["interruption"];
  const privateTransport = request.command === "leads";
  const readOnly = privateTransport || request.command === "list";
  const options = privateTransport ? PRIVATE_SSH_OPTIONS : SSH_OPTIONS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const abort = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const replyFrames = "requests" in request ? request.requests.length : 1;
  const { child, output, stop } = startSshRequest(
    [...options, device, readOnly ? readCommand(false) : REMOTE_COMMAND],
    // Each result can occupy a broker frame; leave room for the SSH reply envelope.
    (replyFrames + 1) * MAX_FRAME_SIZE_BYTES,
    privateTransport,
  );
  // execFile's abort callback can run while SSH is still alive. Own cancellation
  // and wait for close, releasing pipes even if SSH has already exited.
  const cancellation = addAbortListener(abort, () => {
    interruption = abort.reason === timeout.reason ? "timeout" : "cancelled";
    stopSshRequest(child, stop);
  });
  child.stdin?.on("error", () => {
    // ssh can exit before it reads the request; its exit status says why.
  });
  child.stdout?.once("data", () => {
    if (!abort.aborted && child.stdin !== null && !child.stdin.destroyed) {
      requested = true;
      child.stdin.end(JSON.stringify(request));
    }
  });
  await new Promise<void>((closed) => {
    child.once("close", () => {
      cancellation[Symbol.dispose]();
      closed();
    });
  });
  return { ...(await output), requested, interruption };
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.trim() ?? "";
}

function replyOf({ stdout }: Exit): Reply | undefined {
  try {
    const reply: unknown = JSON.parse(lastLine(stdout));
    return isRecord(reply) && reply["version"] === 1 ? reply : undefined;
  } catch {
    return undefined;
  }
}

function noReply({ error, stderr, requested, interruption }: Exit): {
  readonly reason: string;
  readonly unreachable: boolean;
  readonly ran: boolean;
} {
  const words = lastLine(stderr)
    .slice(0, 200)
    .replace(/^ssh: /, "");
  const notRun = NOT_RUN.get(error?.code);
  if (notRun !== undefined) {
    return { reason: notRun, unreachable: false, ran: false };
  }
  if (error?.code === SSH_FAILED) {
    return { reason: words === "" ? "ssh failed" : words, unreachable: true, ran: requested };
  }
  return {
    reason: words === "" ? stopped(error, interruption) : words,
    unreachable: false,
    ran: requested,
  };
}

function stopped(error: ExecFileException | null, interruption: Exit["interruption"]): string {
  if (interruption === "timeout") {
    return "ssh timed out";
  }
  if (interruption === "cancelled") {
    return "The operation was aborted";
  }
  if (typeof error?.signal === "string") {
    return `ssh was stopped by ${error.signal}`;
  }
  if (typeof error?.code === "number") {
    return `exit status ${error.code}`;
  }
  return error?.message ?? "unreadable reply";
}

function sessionsOf(reply: Reply): readonly SessionInfo[] | undefined {
  if (!isUnknownArray(reply["sessions"])) {
    return undefined;
  }
  const sessions = reply["sessions"].map(normalizeSessionInfo);
  return sessions.every((session) => session !== null) ? sessions : undefined;
}

function listing(device: string, exit: Exit): DeviceListing {
  const reply = replyOf(exit);
  if (typeof reply?.["error"] === "string") {
    return { device, failure: `not listed: ${lastLine(reply["error"]).slice(0, 200)}` };
  }
  const sessions = reply === undefined ? undefined : sessionsOf(reply);
  if (sessions !== undefined && finiteNumber(reply?.["now"])) {
    return { device, sessions, now: reply["now"] };
  }
  const { reason, unreachable } = noReply(exit);
  return { device, failure: unreachable ? `unreachable (${reason})` : `not listed: ${reason}` };
}

function receiptOf(value: unknown): SendResult | undefined {
  if (
    !isRecord(value) ||
    typeof value["id"] !== "string" ||
    typeof value["accepted"] !== "boolean" ||
    typeof value["delivered"] !== "boolean"
  ) {
    return undefined;
  }
  return {
    id: value["id"],
    accepted: value["accepted"],
    delivered: value["delivered"],
    ...(value["queued"] === true ? { queued: true } : {}),
    ...(typeof value["reason"] === "string" ? { reason: value["reason"] } : {}),
  };
}

type Exchange =
  | { readonly kind: "not-sent"; readonly error: Error }
  | { readonly kind: "unknown"; readonly error: Error }
  | { readonly kind: "accepted"; readonly receipt: SendResult };

function notSent(messageId: string, cause: Readonly<Error>): SendError {
  return new SendError({ kind: "not-sent", messageId }, cause);
}
function unknown(messageId: string, words: string): SendError {
  return new SendError({ kind: "unconfirmed", messageId }, new Error(words));
}

function unanswered(
  device: string,
  messageId: string,
  exit: Exit,
): Extract<Exchange, { kind: "not-sent" | "unknown" }> {
  const { reason, unreachable, ran } = noReply(exit);
  if (exit.interruption === "cancelled") {
    return ran
      ? { kind: "unknown", error: unknown(messageId, "Cancelled") }
      : { kind: "not-sent", error: notSent(messageId, new Error("Cancelled")) };
  }
  return ran
    ? {
        kind: "unknown",
        error: unknown(
          messageId,
          `Delivery unknown: ${device} gave no answer after the request was handed over (${reason}). ${CHECK_FIRST}`,
        ),
      }
    : {
        kind: "not-sent",
        error: notSent(
          messageId,
          new Error(`Not sent to ${device}: ${unreachable ? `unreachable (${reason})` : reason}`),
        ),
      };
}

function exchange(device: string, messageId: string, reply: Reply): Exchange {
  const receipt = receiptOf(reply["receipt"]);
  if (typeof reply["error"] !== "string") {
    if (receipt === undefined) {
      return {
        kind: "unknown",
        error: unknown(
          messageId,
          `Delivery unknown: ${device} gave an unreadable answer. ${CHECK_FIRST}`,
        ),
      };
    }
    return { kind: "accepted", receipt };
  }
  if (receipt !== undefined) {
    return { kind: "accepted", receipt };
  }
  if (reply["deliveryUnknown"] === true) {
    return {
      kind: "unknown",
      error: unknown(
        messageId,
        `Delivery unknown: ${device} did not confirm the delivery (${reply["error"]}). ${CHECK_FIRST}`,
      ),
    };
  }
  return {
    kind: "not-sent",
    error: notSent(messageId, refusal(reply["error"], reply["code"])),
  };
}

function refusal(words: string, code: unknown): Error {
  return code === "ambiguous_target" ? new RecoveryError(code, words) : new Error(words);
}

function lastReply(target: DeviceAddress, reply: Reply | undefined, exit: Exit): LastMessageResult {
  const address = `${target.name}@${target.device}`;
  const result = reply?.["result"];
  if (isLastMessageResult(result)) {
    if (target.exact === true && !("error" in result) && result.session.id !== target.name) {
      throw new Error(`${address}: remote returned history for a different session`);
    }
    return result;
  }
  const reason = reply?.["error"];
  if (typeof reason !== "string") {
    throw new Error(`${address}: ${noReply(exit).reason}`);
  }
  const code = reply?.["code"];
  const words = reason.startsWith(`Target "${address}"`) ? reason : `${address}: ${reason}`;
  throw refusal(words, code);
}

type Access =
  | { readonly self: string; readonly others: readonly string[] }
  | { readonly refusal: string };
type DeviceConfig = Pick<IntercomConfig, "device" | "otherDevices"> & {
  readonly listTimeoutMs?: number;
};

async function listPeer(
  device: string,
  request: RemoteRequest,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<DeviceListing> {
  if (signal?.aborted === true) {
    return { device, failure: "not listed: cancelled" };
  }
  const exit = await run(device, request, signal, timeoutMs);
  const result = listing(device, exit);
  if ("sessions" in result || exit.interruption === undefined) {
    return result;
  }
  if (exit.interruption === "cancelled") {
    return { device, failure: "not listed: cancelled" };
  }
  const reason = timeoutMs === undefined ? "ssh timed out" : `timed out after ${timeoutMs} ms`;
  return { device, failure: `not listed: ${reason}` };
}

function batchDevice(targets: readonly DeviceAddress[]): string {
  const device = targets[0]?.device;
  if (
    device === undefined ||
    targets.some((target) => target.device.toLowerCase() !== device.toLowerCase())
  ) {
    throw new Error("Expected targets for one remote device.");
  }
  return device;
}

function batchResult<T>(read: () => T): DeviceBatchResult<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    return { ok: false, error };
  }
}

function sendReply(
  target: DeviceTarget,
  id: string,
  reply: Reply | undefined,
  exit: Exit,
): RemoteSendResult {
  const { device } = target;
  const result = reply === undefined ? unanswered(device, id, exit) : exchange(device, id, reply);
  if (result.kind === "not-sent" || result.kind === "unknown") {
    throw result.error;
  }
  if (result.receipt.id !== id) {
    throw unknown(
      id,
      `Delivery unknown: ${device} returned a receipt for another message. ${CHECK_FIRST}`,
    );
  }
  const resolved = reply?.["recipient"];
  // Older helpers may omit the recipient. Only an exact dispatch can prove it without a reply field.
  const peer = resolved === undefined && target.exact === true ? target.name : resolved;
  return result.receipt.accepted &&
    safeLabel(peer) &&
    (target.exact !== true || peer === target.name)
    ? { ...result.receipt, recipient: `${peer}@${device}` }
    : result.receipt;
}

/** Read local leads on one remote broker. Never forward a device's own discoveries. */
export async function listDeviceLeads(
  device: string,
  origin: string,
  signal?: AbortSignal,
  subscribe = false,
): Promise<readonly SessionInfo[] | undefined> {
  const request = {
    version: 1,
    command: "leads",
    origin,
    ...(subscribe && { subscribe }),
  } as const;
  const exit = await run(device, request, signal);
  const result = listing(device, exit);
  return "sessions" in result ? result.sessions : undefined;
}

function access(config: DeviceConfig, child: boolean, configPath: string): Access {
  if (child) {
    return { refusal: "Only a main session reaches other devices. Ask your main to do it." };
  }
  if (config.device === undefined || config.otherDevices.length === 0) {
    const missing: string[] = [];
    if (config.device === undefined) {
      missing.push('"device" (this device\'s SSH alias)');
    }
    if (config.otherDevices.length === 0) {
      missing.push('"otherDevices" (the SSH aliases of your other devices)');
    }
    return {
      refusal: `No devices are configured. Set ${missing.join(" and ")} in ${configPath}.`,
    };
  }
  return { self: config.device, others: config.otherDevices };
}

export class RemoteDevices {
  private readonly config: DeviceConfig;
  private readonly child: boolean;
  private readonly configPath: () => string;
  constructor(
    config: DeviceConfig,
    child: boolean,
    configPath: () => string = () => intercomConfigPath(),
  ) {
    this.config = config;
    this.child = child;
    this.configPath = configPath;
  }
  private access(): Access {
    return access(this.config, this.child, this.configPath());
  }
  async list(
    selector: string,
    signal?: AbortSignal,
    onUpdate?: (listings: readonly DeviceListing[], pending: readonly string[]) => void,
  ): Promise<{ readonly listings: readonly DeviceListing[] } | { readonly refusal: string }> {
    const self = this.config.device;
    const wanted = selector.toLowerCase();
    if (self !== undefined && wanted === self.toLowerCase()) {
      return { refusal: `"${self}" is this device. Omit 'device' to list its sessions.` };
    }
    const resolved = this.access();
    if ("refusal" in resolved) {
      return resolved;
    }
    const { others } = resolved;
    const request: RemoteRequest = { version: 1, command: "list", origin: resolved.self };
    if (selector !== "all") {
      const device = others.find((alias) => alias.toLowerCase() === wanted);
      if (device === undefined) {
        return {
          refusal: `Unknown device ${JSON.stringify(selector)}. Use "all" or one of: ${others.join(", ")}.`,
        };
      }
      return { listings: [await listPeer(device, request, undefined, signal)] };
    }
    const perPeerMs = this.config.listTimeoutMs ?? 5000;
    const completed = new Map<number, DeviceListing>();
    const listings = await Promise.all(
      others.map(async (device, index) => {
        const result = await listPeer(device, request, perPeerMs, signal).catch(
          (error: unknown) => ({ device, failure: `not listed: ${errorMessage(error)}` }),
        );
        if (onUpdate !== undefined && signal?.aborted !== true) {
          completed.set(index, result);
          if (completed.size < others.length) {
            const rows: DeviceListing[] = [];
            const pending: string[] = [];
            for (const [position, alias] of others.entries()) {
              const row = completed.get(position);
              if (row === undefined) {
                pending.push(alias);
              } else {
                rows.push(row);
              }
            }
            onUpdate(rows, pending);
          }
        }
        return result;
      }),
    );
    return { listings };
  }
  // Configured `@device` suffixes take case-insensitive precedence over local names.
  destination(to: string): Omit<DeviceTarget, "origin"> | LocalDeviceTarget | undefined {
    const target = to.trim();
    const at = target.lastIndexOf("@");
    if (at < 1) {
      return undefined;
    }
    const name = target.slice(0, at).trim();
    const wanted = target.slice(at + 1).toLowerCase();
    if (wanted === this.config.device?.toLowerCase()) {
      return { kind: "local", name, suffix: target.slice(at) };
    }
    const device = this.config.otherDevices.find((alias) => alias.toLowerCase() === wanted);
    return device === undefined ? undefined : { kind: "remote", device, name };
  }
  address(to: string): DeviceTarget | LocalDeviceTarget | undefined {
    const destination = this.destination(to);
    if (destination?.kind !== "remote") {
      return destination;
    }
    const resolved = this.access();
    if ("refusal" in resolved) {
      throw new Error(resolved.refusal);
    }
    return { ...destination, origin: resolved.self };
  }
  async resolveBatch<T extends DeviceAddress>(
    targets: readonly T[],
    signal?: AbortSignal,
  ): Promise<readonly DeviceBatchResult<T>[]> {
    const authorization = this.access();
    if ("refusal" in authorization) {
      throw new Error(authorization.refusal);
    }
    signal?.throwIfAborted();
    const device = batchDevice(targets);
    const request = { version: 1, command: "list", origin: authorization.self } as const;
    const snapshot = await listPeer(device, request, undefined, signal);
    signal?.throwIfAborted();
    if ("failure" in snapshot) {
      throw new Error(`${device}: ${snapshot.failure}`);
    }
    return targets.map((target) =>
      batchResult(() => {
        const address = `${target.name}@${device}`;
        const id =
          target.exact === true
            ? snapshot.sessions.find((session) => session.id === target.name)?.id
            : resolveListedTarget(snapshot.sessions, target.name, `@${device}`);
        if (id === null || id === undefined) {
          throw new Error(`Target "${address}": Session not found`);
        }
        return { ...target, name: id, exact: true };
      }),
    );
  }
  private async resolveSender(
    sender: Sender,
    messageId: string,
    explicit?: Pick<SessionInfo, "id" | "name" | "cwd">,
  ): Promise<Pick<SessionInfo, "id" | "name" | "cwd">> {
    if (explicit !== undefined) {
      return explicit;
    }
    if (sender.sessionId === null) {
      throw new SendError(
        { kind: "not-sent", messageId },
        new Error("Current session is not connected to intercom."),
      );
    }
    try {
      const listed = await sender.listSessions(sender.sessionId);
      const from = listed.find((session) => session.id === sender.sessionId);
      if (from === undefined) {
        throw new Error("Current session is missing from intercom session list.");
      }
      return from;
    } catch (error) {
      throw new SendError(
        { kind: "not-sent", messageId },
        error instanceof Error ? error : new Error("Unknown sender"),
      );
    }
  }
  async send(
    sender: Sender,
    target: DeviceTarget,
    message: DeviceMessage,
  ): Promise<RemoteSendResult> {
    const { options, signal } = message;
    const messageId = options.messageId ?? randomUUID();
    sendPacket({ to: target.name, messageId, options });
    const from = await this.resolveSender(sender, messageId, message.from);
    const request: RemoteMessage = {
      version: 1,
      command: target.exact ? "send-exact" : "send",
      origin: target.origin,
      device: target.device,
      from: { id: from.id, name: from.name ?? from.id, cwd: from.cwd },
      nativeSender: true,
      to: target.name,
      message: { ...options, messageId },
    };
    const exit = await run(target.device, request, signal);
    return sendReply(target, messageId, replyOf(exit), exit);
  }
  async last(
    target: DeviceAddress,
    query: LastMessageQuery,
    signal?: AbortSignal,
  ): Promise<LastMessageResult> {
    const authorization = this.access();
    if ("refusal" in authorization) {
      throw new Error(authorization.refusal);
    }
    signal?.throwIfAborted();
    const request: RemoteLast = {
      version: 1,
      command: "last",
      origin: authorization.self,
      device: target.device,
      to: target.name,
      ...(target.exact === true ? { exact: true } : {}),
      query,
    };
    const exit = await run(target.device, request, signal);
    return lastReply(target, replyOf(exit), exit);
  }
  private async batch(
    origin: string,
    device: string,
    items: readonly RemoteBatchItem[],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const exit = await run(
      device,
      { version: 1, command: "batch", origin, requests: items },
      signal,
    );
    const reply = replyOf(exit);
    const results = reply?.["results"];
    const forItem = (index: number): Reply | undefined => {
      // A top-level rejection (e.g. an older CLI) means no item was attempted.
      if (typeof reply?.["error"] === "string") {
        return reply;
      }
      const item = isUnknownArray(results) ? results[index] : undefined;
      return isRecord(item) && item["version"] === 1 ? item : undefined;
    };
    return { exit, forItem };
  }
  async sendBatch(
    sender: Sender,
    targets: readonly DeviceTarget[],
    message: DeviceMessage,
  ): Promise<readonly DeviceBatchResult<RemoteSendResult>[]> {
    const authorization = this.access();
    if ("refusal" in authorization) {
      throw new Error(authorization.refusal);
    }
    const { options, signal } = message;
    const device = batchDevice(targets);
    const requests = targets.map((target) => ({ target, messageId: randomUUID() }));
    const from =
      signal?.aborted === true
        ? undefined
        : await this.resolveSender(sender, requests[0]?.messageId ?? randomUUID(), message.from);
    if (from === undefined || signal?.aborted === true) {
      return requests.map(({ messageId }) => ({
        ok: false,
        error: notSent(messageId, new Error("Cancelled")),
      }));
    }
    const items: RemoteBatchItem[] = [];
    const prepared = requests.map(({ target, messageId }) =>
      batchResult(() => {
        sendPacket({ to: target.name, messageId, options });
        const index =
          items.push({
            command: target.exact === true ? "send-exact" : "send",
            device: target.device,
            from: { id: from.id, name: from.name ?? from.id, cwd: from.cwd },
            nativeSender: true,
            to: target.name,
            message: { ...options, messageId },
          }) - 1;
        return { index, messageId, target };
      }),
    );
    if (items.length === 0) {
      return prepared.filter((item) => !item.ok);
    }
    const { exit, forItem } = await this.batch(authorization.self, device, items, signal);
    return prepared.map((item) => {
      if (!item.ok) {
        return item;
      }
      const { index, messageId, target } = item.value;
      return batchResult(() => sendReply(target, messageId, forItem(index), exit));
    });
  }
  async lastBatch(
    targets: readonly DeviceAddress[],
    query: LastMessageQuery,
    signal?: AbortSignal,
  ): Promise<readonly DeviceBatchResult<LastMessageResult>[]> {
    const authorization = this.access();
    if ("refusal" in authorization) {
      throw new Error(authorization.refusal);
    }
    const device = batchDevice(targets);
    const items = targets.map((target): RemoteBatchItem => ({
      command: "last",
      device: target.device,
      to: target.name,
      ...(target.exact === true ? { exact: true } : {}),
      query,
    }));
    try {
      const { exit, forItem } = await this.batch(authorization.self, device, items, signal);
      return targets.map((target, index) =>
        batchResult(() => lastReply(target, forItem(index), exit)),
      );
    } catch (error) {
      return targets.map(() => ({ ok: false, error }) as const);
    }
  }
}
