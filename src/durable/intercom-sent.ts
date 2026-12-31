import { NAME, type Group } from "./state.ts";
import type { Cursor, ToolExecutionApi, Tx } from "./types.ts";

const KIND = "fitchmultz.subagents.intercom.sent";

export type AcceptedRequest = {
  to: string;
  conversationId?: number;
  recipientName?: string | null;
  recipient?: string;
  device?: string;
  transport?: string;
  exact?: true;
};

export function localSendRequestId(taskId: number): string {
  return `${NAME}:send:${taskId}`;
}

export function recordLocalAdmission(
  group: Group,
  taskId: number,
  conversationId: number,
  submissionId: number,
): void {
  const receipt = group.receipts[taskId];
  if (receipt?.["conversationId"] === conversationId) {
    // Keep the original queued result; the submission now proves it reached Durable.
    receipt["submissionId"] = submissionId;
    if (receipt["status"] === "pending") {
      receipt["status"] = "sent";
    }
  }
}

export function nestedSendReference(
  api: ToolExecutionApi,
  message: string | undefined,
): string | undefined {
  return api.caller === "tools" ? /^\S+/u.exec(message ?? "")?.[0] : undefined;
}

export async function nestedSendBoundary(
  tx: Tx,
  conversationId: number,
): Promise<number | undefined> {
  if (tx.appendEntry === undefined) {
    return;
  }
  const entry = (await tx.scanEntries({ conversationId }, 1)).items[0];
  return entry?.conversationId === conversationId && entry.id > 0 ? entry.id : undefined;
}

async function alreadyAppended(tx: Tx, conversationId: number, after: number, taskId: number) {
  // Native task attribution makes this idempotent across a crash after append
  // but before the nested result settles, without another persistent index.
  const query = { conversationId, minEntryId: after, order: "ascending" } as const;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, 32, cursor);
    if (page.items.some((entry) => entry.kind === KIND && entry.byTaskId === taskId)) {
      return true;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

export async function appendNestedSend(
  tx: Tx,
  conversationId: number,
  data: { reference: string; after: number; requests: AcceptedRequest[] },
  replayTaskId?: number,
): Promise<void> {
  if (tx.appendEntry === undefined || data.requests.length === 0) {
    return;
  }
  if (
    replayTaskId !== undefined &&
    (await alreadyAppended(tx, conversationId, data.after, replayTaskId))
  ) {
    return;
  }
  await tx.appendEntry(conversationId, { kind: KIND, data });
}
