import {
  attachmentProblem,
  LAST_MESSAGE_PAGE_LIMIT,
  sendContentProblem,
} from "../shared/intercom-text.ts";
import { validRemoteSessionMetadata, validReturnAddress } from "./remote-metadata.ts";
import {
  finiteNumber,
  isRecord,
  nonNegativeInteger,
  optionalFiniteNumber,
  optionalLabel,
  optionalProjectId,
  optionalTurnError,
  optionalWorkingOn,
  safeLabel,
  type SafeLabel,
} from "./validation.ts";

export { LAST_MESSAGE_PAGE_LIMIT };

export type WakeResult =
  | { readonly status: "requested" }
  | { readonly status: "failed"; readonly reason: string };

export interface SessionInfo {
  readonly id: string;
  readonly name?: string | undefined;
  readonly cwd: string;
  readonly model: string;
  readonly durableMailbox?: true | undefined;
  /** Stable sender for remote-cli deliveries only; the connection keeps its own ID. */
  readonly relaySenderId?: string | undefined;
  readonly nativeSender?: true | undefined;
  /** Exact native sender on the originating device, independent of the local SSH relay. */
  readonly originPeer?: string | undefined;
  /** Omitted by peers predating reader discovery. */
  readonly lastReader?: boolean | undefined;
  /** Opaque same-repository/worktree identity used for ambient peer awareness. */
  readonly repoKey?: string | undefined;
  readonly projectId?: string | undefined;
  /** Local broker scope for a peer executing off the broker's host. */
  readonly machineKey?: string | undefined;
  readonly gitRepo?: string | undefined;
  readonly gitBranch?: string | undefined;
  readonly workingOn?: string | undefined;
  readonly workingOnUpdatedAt?: number | undefined;
  readonly rootSessionId?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly incarnation?: string | undefined;
  readonly guardedDelivery?: 1 | undefined;
  readonly applicationGuard?: string | undefined;
  readonly status?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly lastSeen?: number | undefined;
  readonly lastIntercomActivity?: number | undefined;
  readonly lastTurnError?: string | undefined;
  readonly activeSubagents?: number | undefined;
  readonly activeBackgroundJobs?: number | undefined;
}

export interface ContextTarget {
  readonly rootSessionId: string;
  readonly peerId: string;
  readonly incarnation: string;
}
export interface DeliveryGuard extends ContextTarget {
  readonly applicationGuard: string;
}
export interface PublicationReplyHint {
  readonly tool: string;
  readonly commandId: string;
  readonly commandFingerprint?: string | undefined;
}
export type SendOptions = Omit<Message, "id" | "timestamp" | "content"> &
  Message["content"] & { readonly messageId?: string | undefined };
export function isContextTarget(value: unknown): value is ContextTarget {
  return (
    isRecord(value) &&
    ["rootSessionId", "peerId", "incarnation"].every((key) => safeLabel(value[key]))
  );
}
export function isDeliveryGuard(value: unknown): value is DeliveryGuard {
  return isContextTarget(value) && "applicationGuard" in value && safeLabel(value.applicationGuard);
}
export function isPublicationReplyHint(value: unknown): value is PublicationReplyHint {
  return (
    isRecord(value) &&
    typeof value["tool"] === "string" &&
    /^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(value["tool"]) &&
    typeof value["commandId"] === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value["commandId"]) &&
    (value["commandFingerprint"] === undefined ||
      (typeof value["commandFingerprint"] === "string" &&
        /^[a-f0-9]{64}$/.test(value["commandFingerprint"])))
  );
}
export interface HumanMessageOrigin {
  readonly ownerSessionId: string;
  readonly runId: string;
  readonly index: number;
}
export function isHumanMessageOrigin(value: unknown): value is HumanMessageOrigin {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["ownerSessionId"] === "string" &&
    /^[a-zA-Z0-9_-]+$/.test(value["ownerSessionId"]) &&
    typeof value["runId"] === "string" &&
    /^[a-zA-Z0-9_-]+$/.test(value["runId"]) &&
    nonNegativeInteger(value["index"])
  );
}

export interface Message {
  readonly id: string;
  readonly timestamp: number;
  /** Local bridge mailbox target for a forwarded send; never a reply correlation. */
  readonly returnAddress?: string | undefined;
  /** Recipients verify parent ownership before elevating human origin. */
  readonly human?: HumanMessageOrigin | undefined;
  readonly guard?: DeliveryGuard | undefined;
  readonly replyHint?: PublicationReplyHint | undefined;
  readonly content: {
    readonly text: string;
    readonly attachments?: readonly Attachment[] | undefined;
  };
}
export interface Attachment {
  readonly type: "file" | "snippet" | "context";
  readonly name: string;
  readonly content: string;
  readonly language?: string;
}
export function isAttachment(value: unknown): value is Attachment {
  return attachmentProblem(value) === undefined;
}

function validMessageOrigin(message: Readonly<Record<string, unknown>>): boolean {
  if (!validMessageGuard(message) || !validReturnAddress(message)) {
    return false;
  }
  return message["human"] === undefined || isHumanMessageOrigin(message["human"]);
}

function validMessageGuard(message: Readonly<Record<string, unknown>>): boolean {
  if (message["guard"] === undefined) {
    return message["replyHint"] === undefined;
  }
  return (
    isDeliveryGuard(message["guard"]) &&
    message["human"] === undefined &&
    (message["replyHint"] === undefined || isPublicationReplyHint(message["replyHint"]))
  );
}

export function contentProblem(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return "message must be plain text; remove ANSI escapes and control characters";
  }
  return sendContentProblem(value["text"], value["attachments"]);
}

export function isMessage(value: unknown): value is Message & { readonly id: SafeLabel } {
  if (!isRecord(value) || !safeLabel(value["id"]) || !finiteNumber(value["timestamp"])) {
    return false;
  }
  return validMessageOrigin(value) && contentProblem(value["content"]) === undefined;
}

function validSessionHealth(session: Readonly<Record<string, unknown>>): boolean {
  return (
    [
      session["startedAt"],
      session["lastSeen"],
      session["lastIntercomActivity"],
      session["workingOnUpdatedAt"],
    ].every(optionalFiniteNumber) &&
    optionalTurnError(session["lastTurnError"]) &&
    [session["activeSubagents"], session["activeBackgroundJobs"]].every(
      (value) => value === undefined || nonNegativeInteger(value),
    )
  );
}

function validSessionLineage(value: Readonly<Record<string, unknown>>): boolean {
  return (
    ["rootSessionId", "parentSessionId", "incarnation", "applicationGuard"].every((key) =>
      optionalLabel(value[key]),
    ) &&
    (value["guardedDelivery"] === undefined ||
      (value["guardedDelivery"] === 1 &&
        safeLabel(value["incarnation"]) &&
        safeLabel(value["rootSessionId"]))) &&
    (value["parentSessionId"] === undefined || value["rootSessionId"] === value["parentSessionId"])
  );
}

function validCapabilities(value: Readonly<Record<string, unknown>>): boolean {
  return (
    validRemoteSessionMetadata(value) &&
    (value["originPeer"] === undefined ||
      (value["nativeSender"] === true &&
        safeLabel(value["originPeer"]) &&
        /^[\w-]+@[\w.-]+$/.test(value["originPeer"]))) &&
    (value["lastReader"] === undefined || typeof value["lastReader"] === "boolean")
  );
}

export function isSessionRegistration(value: unknown): value is Omit<SessionInfo, "id"> {
  if (!isRecord(value) || !safeLabel(value["cwd"]) || !safeLabel(value["model"])) {
    return false;
  }
  return (
    [value["name"], value["status"], value["gitRepo"], value["gitBranch"]].every(optionalLabel) &&
    optionalWorkingOn(value["workingOn"]) &&
    validSessionLineage(value) &&
    optionalProjectId(value["projectId"]) &&
    optionalProjectId(value["machineKey"]) &&
    optionalProjectId(value["repoKey"]) &&
    validCapabilities(value) &&
    validSessionHealth(value)
  );
}

export function sessionBusyState(session: SessionInfo): "idle" | "busy" | "unknown" {
  const status = session.status ?? "";
  if (
    status === "idle" ||
    ["idle ", "idle ·", "idle,"].some((prefix) => status.startsWith(prefix))
  ) {
    return "idle";
  }
  if (
    status === "thinking" ||
    status === "working" ||
    ["thinking ", "thinking ·", "thinking,", "working ", "working ·", "working,", "tool:"].some(
      (prefix) => status.startsWith(prefix),
    )
  ) {
    return "busy";
  }
  return "unknown";
}

export function normalizeSessionInfo(value: unknown): SessionInfo | null {
  if (!isRecord(value) || !safeLabel(value["id"])) {
    return null;
  }
  const id = value["id"];
  return isSessionRegistration(value) ? { ...value, id } : null;
}

/** Execution machine identity is meaningful only inside the local broker's roster. */
export function withoutMachineKey(session: SessionInfo): Omit<SessionInfo, "machineKey"> {
  if (session.machineKey === undefined) {
    return session;
  }
  const { machineKey: _local, ...rest } = session;
  return rest;
}

/** Keep relay connection metadata out of delivered messages and their receipts. */
export function messageSender(session: SessionInfo): SessionInfo {
  if (session.relaySenderId === undefined) {
    return session;
  }
  const { relaySenderId, ...from } = session;
  return { ...from, id: relaySenderId };
}

export interface SendResult {
  readonly id: string;
  readonly accepted: boolean;
  readonly delivered: boolean;
  readonly queued?: boolean;
  readonly reason?: string;
}

export function normalizeMessage(value: unknown): Message | null {
  if (!isMessage(value)) {
    return null;
  }
  return {
    id: value.id,
    timestamp: value.timestamp,
    ...(value.returnAddress !== undefined ? { returnAddress: value.returnAddress } : {}),
    ...(value.human !== undefined ? { human: value.human } : {}),
    ...(value.guard !== undefined ? { guard: value.guard } : {}),
    ...(value.replyHint !== undefined ? { replyHint: value.replyHint } : {}),
    content: {
      text: value.content.text,
      ...(value.content.attachments !== undefined
        ? { attachments: value.content.attachments }
        : {}),
    },
  };
}

export interface LastMessageQuery {
  readonly entryId?: string | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

function optionalEntryId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0);
}
export function isLastMessageQuery(value: unknown): boolean {
  return (
    isRecord(value) &&
    value["messageId"] === undefined &&
    optionalEntryId(value["entryId"]) &&
    (value["offset"] === undefined || nonNegativeInteger(value["offset"])) &&
    (value["limit"] === undefined ||
      (nonNegativeInteger(value["limit"]) &&
        value["limit"] > 0 &&
        value["limit"] <= LAST_MESSAGE_PAGE_LIMIT))
  );
}

export type LastMessageResult =
  | {
      readonly session: SessionInfo;
      readonly entryId: string | null;
      readonly text: string;
      readonly offset: number;
      readonly totalLength: number;
      readonly nextOffset?: number;
      readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
    }
  | { readonly error: string };

export interface ReceiptQuery {
  readonly rootSessionId: string;
  readonly messageId: string;
}
export function isReceiptQuery(value: unknown): value is ReceiptQuery {
  return isRecord(value) && [value["rootSessionId"], value["messageId"]].every(safeLabel);
}
export interface NativeReceipt extends ReceiptQuery {
  readonly version: 1;
  readonly sender: {
    readonly peerId: string;
    readonly rootSessionId?: string | undefined;
    readonly incarnation?: string | undefined;
  };
  readonly textSha256: string;
  readonly guard?: DeliveryGuard | undefined;
  readonly replyHint?: PublicationReplyHint | undefined;
  readonly checkpointEntryId: string;
  readonly receivedAt: number;
  /** Historical observations, not a promise that an input is still queued. */
  readonly queued: boolean;
  readonly nativeHandoff: boolean;
  readonly placementEntryId: string | null;
  readonly discarded: boolean;
}
export type ReceiptResult = { readonly receipt: NativeReceipt } | { readonly error: string };

export interface RosterVersion {
  readonly revision: number;
  readonly delta: boolean;
}

/** Local roster updates use ranked rows and bare IDs for removals; device rows remain unranked. */
export type RankedSession = readonly [order: number, row: SessionInfo];
export type SessionListRow = SessionInfo | RankedSession | string;

export type BrokerMessage =
  | { readonly type: "project_changed" }
  | { readonly type: "siblings_changed" }
  | { readonly type: "reconnect" }
  | {
      readonly type: "registered";
      readonly hookWindow?: number;
      readonly brokerVersion: string;
      readonly brokerCommit?: string | undefined;
      readonly brokerRoot?: string | undefined;
      readonly sessionId: string;
      readonly lastMessages?: true;
      readonly lastCancel?: 1;
      readonly receiptReads?: 1;
      readonly guardedDelivery?: 1;
      readonly siblingChanges?: 1;
    }
  | {
      readonly type: "sessions";
      readonly requestId: string;
      readonly siblingRevision?: string | undefined;
      readonly roster?: RosterVersion | undefined;
      readonly sessions: readonly SessionListRow[];
      readonly more?: boolean;
      readonly error?: string;
    }
  | {
      readonly type: "message";
      readonly from: SessionInfo;
      readonly message: Message;
      readonly placementToken?: string;
    }
  | {
      readonly type: "last_request";
      readonly requestId: string;
      readonly from: SessionInfo;
      readonly query: LastMessageQuery | ReceiptQuery;
    }
  | {
      readonly type: "last_response";
      readonly requestId: string;
      readonly result: LastMessageResult | ReceiptResult;
    }
  | { readonly type: "session_left"; readonly sessionId: string }
  | { readonly type: "delivered"; readonly messageId: string; readonly recipient?: string }
  | {
      readonly type: "delivery_queued";
      readonly messageId: string;
      readonly reason: string;
      readonly recipient?: string;
    }
  | {
      readonly type: "delivery_failed" | "delivery_unknown";
      readonly messageId: string;
      readonly reason: string;
    };
