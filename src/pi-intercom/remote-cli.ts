import { hash } from "node:crypto";
import net from "node:net";
import { text } from "node:stream/consumers";
import { IntercomClient } from "./broker/client.ts";
import { createMessageReader, writeMessage } from "./broker/framing.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import { REMOTE_BRIDGE_MODEL, REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import { resolveSessionTarget } from "./session-targets.ts";
import { RecoveryError, sendErrorFacts, type SendProgress } from "./tool-results.ts";
import {
  isLastMessageQuery,
  isMessage,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageResult,
  type SendOptions,
  type SendResult,
  type SessionInfo,
} from "./types.ts";
import { isAddressName, safeLabel } from "./validation.ts";
import { errorMessage, hasErrorCode, isRecord } from "../shared/unknown.ts";

export interface RemoteRequest {
  readonly version: 1;
  readonly command: string;
  readonly origin: string;
}
export interface RemoteMessage extends RemoteRequest {
  readonly command: "send" | "send-exact";
  readonly device: string;
  readonly from: { readonly id: string; readonly name: string; readonly cwd: string };
  readonly nativeSender?: true;
  readonly to: string;
  readonly message: SendOptions;
}
export type RemoteSession = Pick<
  SessionInfo,
  | "id"
  | "name"
  | "cwd"
  | "model"
  | "projectId"
  | "gitRepo"
  | "gitBranch"
  | "workingOn"
  | "workingOnUpdatedAt"
  | "status"
  | "startedAt"
  | "lastSeen"
  | "lastIntercomActivity"
  | "lastTurnError"
  | "lastReader"
>;
export type RemoteReply =
  | {
      readonly version: 1;
      readonly now: number;
      readonly sessions: readonly RemoteSession[];
    }
  | { readonly version: 1; readonly receipt: SendResult }
  | { readonly version: 1; readonly result: LastMessageResult }
  | {
      readonly version: 1;
      readonly error: string;
      readonly code?: string;
      readonly deliveryUnknown?: true;
      readonly receipt?: SendResult;
    };

async function joinBroker(
  session: Pick<SessionInfo, "name" | "cwd" | "relaySenderId" | "nativeSender" | "originPeer">,
): Promise<IntercomClient | undefined> {
  if (!isOwnedBrokerSocket(getBrokerSocketPath())) {
    return undefined;
  }
  const client = new IntercomClient();
  client.on("error", () => {
    // The pending request rejects with the same failure.
  });
  try {
    // Each command gets its own broker-assigned connection ID, even for the same sender.
    await client.connect({ ...session, model: REMOTE_CLI_MODEL });
  } catch (error) {
    await client.disconnect();
    // A socket file without a listener is left by a broker that has exited.
    if (hasErrorCode(error, "ECONNREFUSED") || hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  return client;
}

function listed(session: SessionInfo): RemoteSession {
  return {
    id: session.id,
    name: session.name,
    cwd: session.cwd,
    model: session.model,
    projectId: session.projectId,
    gitRepo: session.gitRepo,
    gitBranch: session.gitBranch,
    workingOn: session.workingOn,
    workingOnUpdatedAt: session.workingOnUpdatedAt,
    status: session.status,
    startedAt: session.startedAt,
    lastSeen: session.lastSeen,
    lastIntercomActivity: session.lastIntercomActivity,
    lastTurnError: session.lastTurnError,
    lastReader: session.lastReader,
  };
}

type Input = Readonly<Record<string, unknown>>;

function print(reply: RemoteReply): void {
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

async function last(request: RemoteRequest, input: Input): Promise<RemoteReply> {
  const { to, query } = input;
  if (!safeLabel(to) || !isRecord(query) || !isLastMessageQuery(query)) {
    throw new Error(
      `Expected a target and a last-message query (limit 1-${LAST_MESSAGE_PAGE_LIMIT}).`,
    );
  }
  const client = await joinBroker({ name: `intercom-last@${request.origin}`, cwd: process.cwd() });
  if (client === undefined) {
    return { version: 1, error: "No Pi session is connected there" };
  }
  try {
    const peer = await resolveConnectedTarget(client, to);
    const result = await client.last(peer ?? to, {
      ...(typeof query.entryId === "string" ? { entryId: query.entryId } : {}),
      ...(typeof query.offset === "number" ? { offset: query.offset } : {}),
      ...(typeof query.limit === "number" ? { limit: query.limit } : {}),
    });
    return "error" in result ? { version: 1, error: result.error } : { version: 1, result };
  } finally {
    await client.disconnect();
  }
}
async function list(request: RemoteRequest): Promise<RemoteReply> {
  const client = await joinBroker({
    name: `intercom-list@${request.origin}`,
    cwd: process.cwd(),
  });
  if (client === undefined) {
    return { version: 1, now: Date.now(), sessions: [] };
  }
  try {
    if (request.command === "leads") {
      const sessions = await client.projectLeads(true);
      return sessions === undefined
        ? { version: 1, error: "Could not read project leads" }
        : { version: 1, now: Date.now(), sessions };
    }
    const sessions = await client.listSessions();
    return {
      version: 1,
      now: Date.now(),
      sessions: sessions.filter(({ model }) => model !== REMOTE_CLI_MODEL).map(listed),
    };
  } finally {
    await client.disconnect();
  }
}

function sendOptions(value: unknown, nativeSender: boolean): SendOptions {
  if (!isRecord(value)) {
    throw new Error("Invalid message format");
  }
  if (nativeSender && value.returnAddress !== undefined) {
    throw new Error("returnAddress is only for forwarded sends.");
  }
  const message = {
    id: value.messageId,
    timestamp: 0,
    returnAddress: value.returnAddress,
    content: { text: value.text, attachments: value.attachments },
  };
  if (!isMessage(message)) {
    throw new Error("Invalid message format");
  }
  const { id, timestamp: _clock, content, ...options } = message;
  return { ...options, ...content, messageId: id };
}

function senderOf(from: unknown): RemoteMessage["from"] | undefined {
  if (!isRecord(from)) {
    return undefined;
  }
  const { id, name, cwd } = from;
  return safeLabel(id) && safeLabel(name) && safeLabel(cwd) ? { id, name, cwd } : undefined;
}

function parseMessage(request: RemoteRequest, input: Input): RemoteMessage {
  const { device, to, nativeSender } = input;
  const from = senderOf(input.from);
  if (!isAddressName(device) || from === undefined || typeof to !== "string") {
    throw new Error("Expected a device, a sender, a target and a message.");
  }
  return {
    ...request,
    command: request.command === "send-exact" ? "send-exact" : "send",
    device,
    from,
    to,
    message: sendOptions(input.message, nativeSender === true),
    ...(nativeSender === true ? { nativeSender } : {}),
  };
}

function failed(error: unknown, progress: SendProgress, words: string): RemoteReply {
  return {
    version: 1,
    error: words,
    ...(error instanceof RecoveryError ? { code: error.code } : {}),
    ...(sendErrorFacts(error, progress).deliveryUnknown ? { deliveryUnknown: true } : {}),
    ...(progress.kind === "acknowledged" ? { receipt: progress.result } : {}),
  };
}

async function validateReturnAddress(
  client: IntercomClient,
  returnAddress: string | undefined,
): Promise<void> {
  if (returnAddress === undefined) {
    return;
  }
  const { target } = resolveSessionTarget(await client.listSessions(), returnAddress);
  if (
    target?.model !== REMOTE_BRIDGE_MODEL ||
    target.durableMailbox !== true ||
    target.name?.toLowerCase() !== returnAddress.toLowerCase()
  ) {
    throw new Error(
      `Return address "${returnAddress}" does not resolve to a connected durable bridge mailbox.`,
    );
  }
}

async function recipient(client: IntercomClient, request: RemoteMessage): Promise<string | null> {
  const { to, device } = request;
  if (request.command !== "send-exact") {
    return await resolveConnectedTarget(client, to, `@${device}`);
  }
  // Check visibility on old brokers too, before dispatch. Do not resolve an
  // exact address through the convenience name or prefix matcher.
  if (!(await client.listSessions(to)).some((row) => row.id === to)) {
    throw new Error(`Not sent: original peer ${to}@${device} is no longer connected.`);
  }
  return to;
}

async function deliver(base: RemoteRequest, input: Input): Promise<RemoteReply> {
  const request = parseMessage(base, input);
  const { origin, device, from, to } = request;
  const identity = hash("sha256", `${origin}\0${from.id}`, "hex").slice(0, 32);
  const client = await joinBroker({
    name: `${from.name}@${origin}`,
    cwd: from.cwd,
    relaySenderId: `remote-${identity}`,
    ...(request.nativeSender === true
      ? { nativeSender: request.nativeSender, originPeer: `${from.id}@${origin}` }
      : {}),
  });
  if (client === undefined) {
    return { version: 1, error: `Not sent to ${device}: no Pi session is connected there` };
  }
  let progress: SendProgress = { kind: "not-sent" };
  let peer: string | null = null;
  try {
    peer = await recipient(client, request);
    await validateReturnAddress(client, request.message.returnAddress);
    progress = { kind: "unconfirmed" };
    return {
      version: 1,
      receipt: await client.send(
        { to: peer ?? request.to, ...(request.command === "send-exact" ? { exact: true } : {}) },
        request.message,
      ),
    };
  } catch (error) {
    const words = errorMessage(error);
    return failed(
      error,
      progress,
      peer === null ? words : words.replaceAll(peer, `${to}@${device}`),
    );
  } finally {
    await client.disconnect();
  }
}

const commands: ReadonlyMap<
  string,
  (request: RemoteRequest, input: Input) => Promise<RemoteReply>
> = new Map([
  ["list", list],
  ["leads", list],
  ["last", last],
  ["send", deliver],
  ["send-exact", deliver],
]);

function parseRequest(input: string): { readonly request: RemoteRequest; readonly body: Input } {
  const body: unknown = JSON.parse(input);
  if (
    !isRecord(body) ||
    body.version !== 1 ||
    typeof body.command !== "string" ||
    !isAddressName(body.origin)
  ) {
    throw new Error("Expected a version 1 request with a command and an origin device.");
  }
  return { request: { version: 1, command: body.command, origin: body.origin }, body };
}

async function answer(input: string): Promise<RemoteReply> {
  try {
    const { request, body } = parseRequest(input);
    const command = commands.get(request.command);
    return command === undefined
      ? { version: 1, error: `Unsupported command ${JSON.stringify(request.command)}.` }
      : await command(request, body);
  } catch (error) {
    return { version: 1, error: errorMessage(error) };
  }
}

/** A publication is not a session. It must never start a broker, keep an idle
 * broker alive, or forward arbitrary broker operations from SSH stdin. */
function publishLeads(): void {
  const path = getBrokerSocketPath();
  if (!isOwnedBrokerSocket(path)) {
    return;
  }
  const socket = net.connect(path);
  const stop = () => socket.destroy();
  socket.on("error", stop);
  socket.on("close", () => process.stdin.destroy());
  process.stdout.on("error", stop);
  socket.pipe(process.stdout);
  process.stdin.on("error", stop);
  process.stdin.on("end", () => socket.end());
  process.stdin.on(
    "data",
    createMessageReader((msg) => {
      if (!isRecord(msg) || msg.type !== "publish-leads" || msg.version !== 1) {
        stop();
        return;
      }
      writeMessage(socket, msg);
    }, stop),
  );
}

process.stdout.on("error", () => {
  // The caller is gone; nobody reads the reply.
});
if (process.argv[2] === "publish-leads") {
  publishLeads();
} else {
  const reply = await answer(await text(process.stdin));
  print(reply);
  process.exitCode = "error" in reply ? 1 : 0;
}
