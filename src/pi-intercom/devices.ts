import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { SendError, sendPacket } from "./broker/client-send.ts";
import { createMessageReader, MAX_FRAME_SIZE_BYTES, writeFrame } from "./broker/framing.ts";
import { isLastMessageResult, matchesLastPage } from "./broker/last.ts";
import { BROKER_SOCKET_NAME, MAX_UNIX_SOCKET_PATH_BYTES } from "./broker/paths.ts";
import { BROKER_TRANSITION_NAME } from "./broker/transition.ts";
import { intercomConfigPath, type IntercomConfig } from "./config.ts";
import { resolveRosterTarget } from "./connected-target.ts";
import {
  publicationFrames,
  publishLeadHeader,
  sameLeadFrames,
  type LeadFrames,
} from "./device-lead-wire.ts";
import {
  DETACH_PRIVATE_SSH,
  lastLine,
  noReply,
  NOT_INSTALLED,
  privateSshStop,
  readDeviceBatch,
  readDeviceBatchCommand,
  replyOf,
  startSshRequest,
  stopSshRequest,
  type Exit,
  type Reply,
} from "./device-ssh.ts";
import {
  listDevicesConcurrently,
  parseDeviceListing,
  type DeviceListing,
  type DeviceListResult,
  type DeviceListUpdate,
} from "./device-list.ts";
import type {
  RemoteBatch,
  RemoteBatchItem,
  RemoteLast,
  RemoteList,
  RemoteMessage,
  RemoteRequest,
} from "./remote-protocol.ts";
import { shellQuote } from "./shell-quote.ts";
import { RecoveryError } from "./tool-results.ts";
import type { IntercomTransport } from "./transport.ts";
import type { LastMessageQuery, LastMessageResult, SendResult, SessionInfo } from "./types.ts";
import { isRecord, isUnknownArray, safeLabel } from "./validation.ts";

const CLI_PATHS = ["git/github.com/fitchmultz", "npm/node_modules/@fitchmultz"].map(
  (root) => `~/.pi/agent/${root}/pi-subagents/dist/pi-intercom/remote-cli.js`,
);
// `echo` answers before stdin is written, proving whether a silent connection ever received the request.
const REMOTE_COMMAND = [
  "echo",
  ...CLI_PATHS.map((cli) => `test -f ${cli} && exec node ${cli}`),
  `exit ${NOT_INSTALLED}`,
].join("; ");
// The shell can prove the usual cold case without starting Node. Evidence of
// an owner or transition, and paths it cannot inspect, are for the CLI.
const LIST_IDLE_CHECK = [
  // tcsh expands ![ as history even inside a single-quoted command.
  [
    `idle_dir() { dir="$1";`,
    `case "$dir/" in */../*|*[[:cntrl:]]*) return 1 ;; /*) ;; *) return 1 ;; esac;`,
    `test -n "$dir" && test "\${#dir}" -le ${MAX_UNIX_SOCKET_PATH_BYTES - BROKER_SOCKET_NAME.length - 1} || return 1;`,
    `if [ -d "$dir" ]; then test -x "$dir" || return 1;`,
    `else parent="$dir"; while [ ! -d "$parent" ]; do`,
    `if [ -e "$parent" ] || [ -L "$parent" ]; then return 1; fi;`,
    `parent="\${parent%/*}"; parent="\${parent:-/}"; done; test -x "$parent" || return 1; fi;`,
    `for entry in broker.spawn.lock broker.pid ${BROKER_TRANSITION_NAME} ${BROKER_SOCKET_NAME}; do`,
    `if [ -e "$dir/$entry" ] || [ -L "$dir/$entry" ]; then return 1; fi; done; }`,
  ].join(" "),
  [
    `idle() { if [ "\${PI_INTERCOM_RUNTIME_DIR+x}" ]; then idle_dir "$PI_INTERCOM_RUNTIME_DIR"; return; fi;`,
    `idle_dir "/tmp/$suffix" || return 1;`,
    `for root in "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}" "\${PREFIX:+$PREFIX/tmp}"; do`,
    `if [ -n "$root" ] && [ "$root" != /tmp ]; then idle_dir "$root/$suffix" || return 1; fi; done; }`,
  ].join(" "),
  `if [ -z "\${PI_INTERCOM_RUNTIME_DIR+x}" ]; then suffix="pi-intercom-\${UID:-$(id -u)}"; fi`,
  `if LC_ALL=C idle && LC_ALL=C idle; then printf '{"version":1,"now":%s000,"sessions":[],"idle":true}\\n' "\${EPOCHSECONDS:-$(date +%s)}"; exit 0; fi`,
];

function readCommand(publish: boolean): string {
  const script = [
    ...(publish ? [] : ["echo"]),
    `for cli in ${CLI_PATHS.join(" ")}; do test -f "$cli" && break; done`,
    `test -f "$cli" || exit ${NOT_INSTALLED}`,
    // An old request/reply CLI reads until EOF. Never give it a live stream.
    ...(publish
      ? [
          `cli="\${cli%/*}/publish-leads.js"`,
          `test -f "$cli" || exit ${NOT_INSTALLED}`,
          `if [ "\${PI_INTERCOM_RUNTIME_DIR+x}" ]; then sock="\${PI_INTERCOM_RUNTIME_DIR:+$PI_INTERCOM_RUNTIME_DIR/${BROKER_SOCKET_NAME}}"`,
          `else suffix="pi-intercom-\${UID:-$(id -u)}/${BROKER_SOCKET_NAME}"; sock="/tmp/$suffix"`,
          `for root in "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}" "\${PREFIX:+$PREFIX/tmp}"; do if [ -n "$root" ] && [ -S "$root/$suffix" ]; then sock="$root/$suffix"; break; fi; done; fi`,
          `case "$sock" in */../*|*[[:cntrl:]]*) ;; /*) if [ "\${#sock}" -le ${MAX_UNIX_SOCKET_PATH_BYTES} ] && [ ! -S "$sock" ]; then exit 0; fi ;; esac`,
        ]
      : LIST_IDLE_CHECK),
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
export const SSH_TIMEOUT_MS = 30_000;
export const PUBLISH_LIVENESS_STALE_MS = 60_000;
export const PUBLISH_PROBE_TIMEOUT_MS = 5000;

const EMPTY_LEADS: LeadFrames = new Map();

/** One stream per destination, only while there is work to publish. EOF withdraws
 * the snapshot even when the sending broker is killed without running cleanup. */
export function publishDeviceLeads(
  device: string,
  origin: string,
  onClose: (published: boolean, withdrawn: boolean) => void,
): {
  readonly closed: Promise<void>;
  readonly update: (frames: LeadFrames) => void;
  readonly withdraw: () => void;
  readonly handoff: (until: number, frames: LeadFrames) => void;
  readonly probe: () => void;
  readonly stop: () => void;
} {
  const ssh = spawn("ssh", [...PRIVATE_SSH_OPTIONS, device, readCommand(true)], {
    detached: DETACH_PRIVATE_SSH,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stopSsh = privateSshStop(ssh);
  const closed: PromiseWithResolvers<void> = Promise.withResolvers();
  const header = publishLeadHeader(origin);
  const commit = JSON.stringify({ ...header, leadPatch: 1 });
  let lastHeardAt: number | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let publishDeadlineAt: number | undefined;
  let pending: LeadFrames | undefined;
  let sent = EMPTY_LEADS;
  let writing: Generator<string> | undefined;
  let pongPending = false;
  let handoffUntil: number | undefined;
  let withdrawing = false;
  let supportsHandoff = false;
  let supportsPatch = false;
  let closingForHandoff = false;
  let stopped = false;
  function stop() {
    if (stopped) {
      return;
    }
    stopped = true;
    pending = undefined;
    writing = undefined;
    clearTimeout(deadline);
    deadline = undefined;
    publishDeadlineAt = undefined;
    ssh.stdin.end();
    ssh.stdout.destroy();
    stopSsh();
  }
  function probe() {
    if (
      !stopped &&
      !withdrawing &&
      !deadline &&
      lastHeardAt !== undefined &&
      Date.now() - lastHeardAt >= PUBLISH_LIVENESS_STALE_MS
    ) {
      publishDeadlineAt ??= performance.now() + PUBLISH_PROBE_TIMEOUT_MS;
      deadline = setTimeout(stop, PUBLISH_PROBE_TIMEOUT_MS).unref();
      writeFrame(ssh.stdin, JSON.stringify({ ...header, ping: true }));
    }
  }
  function writePending(): void {
    if (stopped || !ssh.stdin.writable || ssh.stdin.writableNeedDrain) {
      return;
    }
    if (pongPending) {
      pongPending = false;
      if (!writeFrame(ssh.stdin, JSON.stringify({ ...header, pong: true }))) {
        return;
      }
    }
    while (writing) {
      const frame = writing.next();
      if (frame.done === true) {
        writing = undefined;
      } else if (!writeFrame(ssh.stdin, frame.value)) {
        return;
      }
    }
    finishHandoff();
  }
  function finishHandoff(): void {
    if (handoffUntil === undefined) {
      return;
    }
    const remaining = handoffUntil - Date.now();
    handoffUntil = undefined;
    if (remaining <= 0) {
      stop();
      return;
    }
    writeFrame(ssh.stdin, JSON.stringify({ ...header, pong: true, handoffMs: remaining }));
    ssh.stdin.end();
  }
  function flush() {
    if (!pending || deadline || stopped) {
      return;
    }
    writing = publicationFrames(header, commit, supportsPatch ? sent : undefined, pending);
    sent = pending;
    pending = undefined;
    publishDeadlineAt ??= performance.now() + SSH_TIMEOUT_MS;
    const remaining = Math.max(0, publishDeadlineAt - performance.now());
    const timeoutMs = withdrawing ? Math.min(PUBLISH_PROBE_TIMEOUT_MS, remaining) : remaining;
    deadline = setTimeout(stop, timeoutMs).unref();
    writePending();
  }
  ssh.on("error", stop);
  ssh.stdin.on("error", stop);
  ssh.stdin.on("drain", writePending);
  ssh.stdout.on(
    "data",
    createMessageReader((message) => {
      if (closingForHandoff || stopped) {
        return;
      }
      if (isRecord(message) && message["type"] === "ping") {
        lastHeardAt = Date.now();
        pongPending = true;
        writePending();
        return;
      }
      if (!isRecord(message) || message["type"] !== "published") {
        stop();
        return;
      }
      lastHeardAt = Date.now();
      supportsHandoff ||= message["leadHandoff"] === 1;
      supportsPatch ||= message["leadPatch"] === 1;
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
    update(frames): void {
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
      if (sameLeadFrames(frames, sent)) {
        pending = undefined;
        probe();
        return;
      }
      pending = frames;
      flush();
    },
    withdraw(): void {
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
      pending = EMPTY_LEADS;
      flush();
    },
    handoff(until, frames): void {
      const remaining = until - Date.now();
      if (
        !supportsHandoff ||
        withdrawing ||
        !ssh.stdin.writable ||
        remaining <= 0 ||
        !sameLeadFrames(frames, sent)
      ) {
        stop();
        return;
      }
      // Flush a terminal notice and let the existing SSH channel reach EOF. No
      // acknowledgement is needed for the successor to start serving.
      closingForHandoff = true;
      pending = undefined;
      clearTimeout(deadline);
      deadline = setTimeout(stop, Math.min(PUBLISH_PROBE_TIMEOUT_MS, remaining)).unref();
      handoffUntil = until;
      writePending();
    },
    stop,
    probe,
  };
}
const CHECK_FIRST = "Check the recipient before retrying; it may still arrive.";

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

function listing(device: string, exit: Exit, allowRecovery = false): DeviceListing {
  const reply = replyOf(exit);
  if (typeof reply?.["error"] === "string") {
    return { device, failure: `not listed: ${lastLine(reply["error"]).slice(0, 200)}` };
  }
  const parsed = reply === undefined ? undefined : parseDeviceListing(device, reply, allowRecovery);
  if (parsed !== undefined) {
    return parsed;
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

function lastReply(
  target: DeviceAddress,
  query: LastMessageQuery,
  reply: Reply | undefined,
  exit?: Exit,
): LastMessageResult {
  const address = `${target.name}@${target.device}`;
  const result = reply?.["result"];
  if (isLastMessageResult(result)) {
    if (!("error" in result)) {
      if (target.exact === true && result.session.id !== target.name) {
        throw new Error(`${address}: remote returned history for a different session`);
      }
      if (!matchesLastPage(result, query, undefined)) {
        throw new Error(`${address}: remote returned history for a different page`);
      }
    }
    return result;
  }
  const reason = reply?.["error"];
  if (typeof reason !== "string") {
    throw new Error(
      `${address}: ${exit === undefined ? "unreadable reply" : noReply(exit).reason}`,
    );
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

function batchItemOf(reply: Reply | undefined, index: number): Reply | undefined {
  // A top-level rejection (e.g. an older CLI) means no item was attempted.
  if (typeof reply?.["error"] === "string") {
    return reply;
  }
  const results = reply?.["results"];
  const item = isUnknownArray(results) ? results[index] : undefined;
  return isRecord(item) && item["version"] === 1 ? item : undefined;
}

async function listPeer(
  device: string,
  request: RemoteList,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<DeviceListing> {
  const cancelled = { device, failure: "not listed: cancelled", cancelled: true } as const;
  if (signal?.aborted === true) {
    return cancelled;
  }
  const exit = await run(device, request, signal, timeoutMs);
  const result = listing(device, exit, request.recovery === 1);
  if ("sessions" in result || exit.interruption === undefined) {
    return result;
  }
  if (exit.interruption === "cancelled") {
    return cancelled;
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
    onUpdate?: DeviceListUpdate,
    matches?: (listing: DeviceListing) => boolean,
  ): Promise<DeviceListResult | { readonly refusal: string }> {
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
    const request: RemoteList = { version: 1, command: "list", origin: resolved.self, recovery: 1 };
    if (selector !== "all") {
      const device = others.find((alias) => alias.toLowerCase() === wanted);
      if (device === undefined) {
        return {
          refusal: `Unknown device ${JSON.stringify(selector)}. Use "all" or one of: ${others.join(", ")}.`,
        };
      }
      return await listDevicesConcurrently(
        [device],
        (alias, readSignal) => listPeer(alias, request, undefined, readSignal),
        signal,
      );
    }
    const perPeerMs = this.config.listTimeoutMs ?? 5000;
    return await listDevicesConcurrently(
      others,
      (device, searchSignal) => listPeer(device, request, perPeerMs, searchSignal),
      signal,
      onUpdate,
      matches,
    );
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
    const request: RemoteList = {
      version: 1,
      command: "list",
      origin: authorization.self,
      recovery: 1,
    };
    const snapshot = await listPeer(device, request, undefined, signal);
    signal?.throwIfAborted();
    if ("failure" in snapshot) {
      throw new Error(`${device}: ${snapshot.failure}`);
    }
    return targets.map((target) =>
      batchResult(() => {
        const address = `${target.name}@${device}`;
        const id = resolveRosterTarget(snapshot, target.name, `@${device}`, target.exact === true);
        if (id === null) {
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
    return lastReply(target, query, replyOf(exit), exit);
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
    return { exit, forItem: (index: number) => batchItemOf(reply, index) };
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
    onItem?: (index: number, item: DeviceBatchResult<LastMessageResult>) => void,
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
    const settled = new Map<number, DeviceBatchResult<LastMessageResult>>();
    const settle = (index: number, item: DeviceBatchResult<LastMessageResult>) => {
      settled.set(index, item);
      if (signal?.aborted !== true) {
        onItem?.(index, item);
      }
      return item;
    };
    let exit: Exit;
    try {
      const request = {
        version: 1,
        command: "batch",
        origin: authorization.self,
        requests: items,
      } as const;
      const args = [...SSH_OPTIONS, "-T", device, readDeviceBatchCommand(CLI_PATHS)];
      exit = targets.every(({ exact }) => exact === true)
        ? await readDeviceBatch(
            args,
            request,
            (index, reply) => {
              const target = targets[index];
              if (target !== undefined) {
                settle(
                  index,
                  batchResult(() => lastReply(target, query, reply)),
                );
              }
            },
            AbortSignal.timeout(SSH_TIMEOUT_MS),
            signal,
          )
        : await run(device, request, signal);
    } catch (error) {
      return targets.map((_, index) => settled.get(index) ?? settle(index, { ok: false, error }));
    }
    const reply = replyOf(exit);
    return targets.map(
      (target, index) =>
        settled.get(index) ??
        settle(
          index,
          batchResult(() => lastReply(target, query, batchItemOf(reply, index), exit)),
        ),
    );
  }
}
