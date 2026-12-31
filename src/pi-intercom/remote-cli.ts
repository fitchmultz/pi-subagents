import { hash } from "node:crypto";
import { text } from "node:stream/consumers";
import { IntercomClient } from "./broker/client.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";
import { loadConfig } from "./config.ts";
import { resolveConnectedTarget, resolveListedTarget } from "./connected-target.ts";
import { REMOTE_BRIDGE_MODEL, REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import { resolveSessionTarget } from "./session-targets.ts";
import { RecoveryError, sendErrorFacts, type SendProgress } from "./tool-results.ts";
import {
  isLastMessageQuery,
  isMessage,
  LAST_MESSAGE_PAGE_LIMIT,
  withoutMachineKey,
  type LastMessageResult,
  type SendResult,
  type SessionInfo,
} from "./types.ts";
import type { RemoteMessage, RemoteRequest } from "./remote-protocol.ts";
import { isAddressName, safeLabel } from "./validation.ts";
import { errorMessage, hasErrorCode, isRecord, isUnknownArray } from "../shared/unknown.ts";

export type { RemoteMessage, RemoteRequest } from "./remote-protocol.ts";
export type RemoteSession = Pick<
  SessionInfo,
  | "id"
  | "name"
  | "cwd"
  | "model"
  | "projectId"
  | "repoKey"
  | "gitRepo"
  | "gitBranch"
  | "workingOn"
  | "workingOnUpdatedAt"
  | "rootSessionId"
  | "activeSubagents"
  | "activeBackgroundJobs"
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
  | { readonly version: 1; readonly receipt: SendResult; readonly recipient?: string }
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
  const { sendTimeoutMs, listTimeoutMs } = loadConfig();
  const client = new IntercomClient({ sendTimeoutMs, listTimeoutMs });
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
    repoKey: session.repoKey,
    gitRepo: session.gitRepo,
    gitBranch: session.gitBranch,
    workingOn: session.workingOn,
    workingOnUpdatedAt: session.workingOnUpdatedAt,
    ...(session.rootSessionId !== undefined ? { rootSessionId: session.rootSessionId } : {}),
    ...(session.activeSubagents !== undefined ? { activeSubagents: session.activeSubagents } : {}),
    ...(session.activeBackgroundJobs !== undefined
      ? { activeBackgroundJobs: session.activeBackgroundJobs }
      : {}),
    status: session.status,
    startedAt: session.startedAt,
    lastSeen: session.lastSeen,
    lastIntercomActivity: session.lastIntercomActivity,
    lastTurnError: session.lastTurnError,
    lastReader: session.lastReader,
  };
}

type Input = Readonly<Record<string, unknown>>;
type BatchReply = { readonly version: 1; readonly results: readonly RemoteReply[] };
type BatchRecipient = (
  to: string,
  suffix: string,
  exact: boolean,
  operation: "send" | "last",
) => Promise<string>;

function print(reply: RemoteReply | BatchReply): void {
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

function lastQuery(query: unknown) {
  if (!isRecord(query) || !isLastMessageQuery(query)) {
    return;
  }
  return {
    ...(typeof query["entryId"] === "string" ? { entryId: query["entryId"] } : {}),
    ...(typeof query["offset"] === "number" ? { offset: query["offset"] } : {}),
    ...(typeof query["limit"] === "number" ? { limit: query["limit"] } : {}),
  };
}

async function last(
  request: RemoteRequest,
  input: Input,
  select?: BatchRecipient,
): Promise<RemoteReply> {
  const { to, device, exact } = input;
  const query = lastQuery(input["query"]);
  if (
    !safeLabel(to) ||
    query === undefined ||
    (device !== undefined && !isAddressName(device)) ||
    (exact !== undefined && exact !== true)
  ) {
    throw new Error(
      `Expected a target and a last-message query (limit 1-${LAST_MESSAGE_PAGE_LIMIT}).`,
    );
  }
  const suffix = device === undefined ? "" : `@${device}`;
  const selected = await select?.(to, suffix, exact === true, "last");
  const client = await joinBroker({ name: `intercom-last@${request.origin}`, cwd: process.cwd() });
  if (client === undefined) {
    return { version: 1, error: "No Pi session is connected there" };
  }
  try {
    const resolved = selected ?? (exact === true ? to : await resolveCliTarget(client, to, suffix));
    if (resolved === null) {
      return { version: 1, error: "Session not found" };
    }
    const result = await client.last({ to: resolved, exact: true }, query);
    return "error" in result
      ? { version: 1, error: result.error }
      : { version: 1, result: { ...result, session: withoutMachineKey(result.session) } };
  } finally {
    await client.disconnect();
  }
}

async function listedTargets(client: IntercomClient, target?: string): Promise<SessionInfo[]> {
  return (await client.listSessions(target)).filter(({ model }) => model !== REMOTE_CLI_MODEL);
}

function resolveCliTarget(
  client: IntercomClient,
  to: string,
  suffix: string,
): Promise<string | null> {
  return resolveConnectedTarget(
    { listSessions: (target) => listedTargets(client, target) },
    to,
    suffix,
  );
}

async function list(request: RemoteRequest, input: Input): Promise<RemoteReply> {
  const client = await joinBroker({
    name: `intercom-list@${request.origin}`,
    cwd: process.cwd(),
  });
  if (client === undefined) {
    return { version: 1, now: Date.now(), sessions: [] };
  }
  try {
    if (request.command === "leads") {
      const sessions = await client.projectLeads(
        true,
        input["subscribe"] === true ? request.origin : undefined,
      );
      return sessions === undefined
        ? { version: 1, error: "Could not read project leads" }
        : { version: 1, now: Date.now(), sessions };
    }
    const sessions = await listedTargets(client);
    return {
      version: 1,
      now: Date.now(),
      sessions: sessions.map(listed),
    };
  } finally {
    await client.disconnect();
  }
}

function sendOptions(value: unknown, nativeSender: boolean): RemoteMessage["message"] {
  if (!isRecord(value)) {
    throw new Error("Invalid message format");
  }
  if (nativeSender && value["returnAddress"] !== undefined) {
    throw new Error("returnAddress is only for forwarded sends.");
  }
  const message = {
    id: value["messageId"],
    timestamp: 0,
    returnAddress: value["returnAddress"],
    content: { text: value["text"], attachments: value["attachments"] },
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
  const from = senderOf(input["from"]);
  if (!isAddressName(device) || from === undefined || typeof to !== "string") {
    throw new Error("Expected a device, a sender, a target and a message.");
  }
  return {
    ...request,
    command: request.command === "send-exact" ? "send-exact" : "send",
    device,
    from,
    to,
    message: sendOptions(input["message"], nativeSender === true),
    ...(nativeSender === true ? { nativeSender } : {}),
  };
}

function failed(error: unknown, progress: SendProgress, words: string): RemoteReply {
  return {
    version: 1,
    error: words,
    ...(error instanceof RecoveryError ? { code: error.code } : {}),
    ...(sendErrorFacts(error, progress).deliveryUnknown ? { deliveryUnknown: true } : {}),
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
    return await resolveCliTarget(client, to, `@${device}`);
  }
  // Check visibility on old brokers too, before dispatch. Do not resolve an
  // exact address through the convenience name or prefix matcher.
  if (!(await client.listSessions(to)).some((row) => row.id === to)) {
    throw new Error(`Not sent: original peer ${to}@${device} is no longer connected.`);
  }
  return to;
}

async function deliver(
  base: RemoteRequest,
  input: Input,
  select?: BatchRecipient,
): Promise<RemoteReply> {
  const request = parseMessage(base, input);
  const { origin, device, from, to } = request;
  const selected = await select?.(to, `@${device}`, request.command === "send-exact", "send");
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
    peer = selected ?? (await recipient(client, request));
    await validateReturnAddress(client, request.message.returnAddress);
    if (peer === null) {
      return {
        version: 1,
        receipt: {
          id: request.message.messageId,
          accepted: false,
          delivered: false,
          reason: "Session not found",
        },
      };
    }
    progress = { kind: "unconfirmed" };
    return {
      version: 1,
      recipient: peer,
      receipt: await client.send({ to: peer, exact: true }, request.message),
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

async function batchItem(
  base: RemoteRequest,
  input: unknown,
  select?: BatchRecipient,
): Promise<RemoteReply> {
  try {
    if (!isRecord(input)) {
      throw new Error("Expected a batch request item.");
    }
    const command = input["command"];
    if (command !== "send" && command !== "send-exact" && command !== "last") {
      throw new Error("Expected a send, send-exact, or last batch item.");
    }
    const request = { ...base, command };
    return await (command === "last"
      ? last(request, input, select)
      : deliver(request, input, select));
  } catch (error) {
    return failed(error, { kind: "not-sent" }, errorMessage(error));
  }
}

function batchRecipient(origin: string): BatchRecipient {
  let snapshot: Promise<readonly SessionInfo[]> | undefined;
  const seen = new Set<string>();
  async function listTargets() {
    const client = await joinBroker({ name: `intercom-list@${origin}`, cwd: process.cwd() });
    if (client === undefined) {
      return [];
    }
    try {
      return await listedTargets(client);
    } finally {
      await client.disconnect();
    }
  }
  return async (to, suffix, exact, operation) => {
    const sessions = await (snapshot ??= listTargets());
    const id = exact
      ? sessions.find((session) => session.id === to)?.id
      : resolveListedTarget(sessions, to, suffix);
    if (id === null || id === undefined) {
      throw new Error("Session not found");
    }
    const key = `${operation}\0${id}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate batch target "${to}${suffix}".`);
    }
    seen.add(key);
    return id;
  };
}

async function batch(request: RemoteRequest, input: Input): Promise<BatchReply> {
  const requests = input["requests"];
  if (!isUnknownArray(requests) || requests.length === 0) {
    throw new Error("Expected a non-empty array of batch request items.");
  }
  const select = requests.length > 1 ? batchRecipient(request.origin) : undefined;
  return {
    version: 1,
    results: await Promise.all(requests.map((item) => batchItem(request, item, select))),
  };
}

function parseRequest(input: string): { readonly request: RemoteRequest; readonly body: Input } {
  const body: unknown = JSON.parse(input);
  if (
    !isRecord(body) ||
    body["version"] !== 1 ||
    typeof body["command"] !== "string" ||
    !isAddressName(body["origin"])
  ) {
    throw new Error("Expected a version 1 request with a command and an origin device.");
  }
  return { request: { version: 1, command: body["command"], origin: body["origin"] }, body };
}

async function answer(input: string): Promise<RemoteReply | BatchReply> {
  try {
    const { request, body } = parseRequest(input);
    if (request.command === "batch") {
      return await batch(request, body);
    }
    const command = commands.get(request.command);
    return command === undefined
      ? { version: 1, error: `Unsupported command ${JSON.stringify(request.command)}.` }
      : await command(request, body);
  } catch (error) {
    return {
      version: 1,
      error: errorMessage(error),
      ...(error instanceof RecoveryError ? { code: error.code } : {}),
    };
  }
}

process.stdout.on("error", () => {
  // The caller is gone; nobody reads the reply.
});
const reply = await answer(await text(process.stdin));
print(reply);
process.exitCode = "error" in reply ? 1 : 0;
