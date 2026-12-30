import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";
import { hasVisibleText } from "./harness/delivery.ts";
import { getSanitizedAssistantError } from "./message-format.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
} from "./types.ts";
import { safeLabel } from "./validation.ts";

export type NativeHistory = Pick<ExtensionContext["sessionManager"], "getBranch">;
type BranchEntry = ReturnType<NativeHistory["getBranch"]>[number];
type LiveHistory = Pick<ExtensionContext["sessionManager"], "getLeafId"> & {
  readonly getEntry: (id: string, options?: { images: "defer" }) => BranchEntry | undefined;
};

function* newestFirst(manager: NativeHistory | LiveHistory): Generator<BranchEntry> {
  if (!("getLeafId" in manager)) {
    // The parked child owner supplies only its captured branch.
    const branch = getDeferredBranch(manager);
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry !== undefined) {
        yield entry;
      }
    }
    return;
  }
  let id = manager.getLeafId();
  while (id !== null) {
    const entry = manager.getEntry(id, { images: "defer" });
    if (!entry) {
      return;
    }
    yield entry;
    id = entry.parentId;
  }
}

function latestTurnFailure(entry: BranchEntry | undefined, pinnedId?: string) {
  if (pinnedId !== undefined || entry?.type !== "message" || !safeLabel(entry.id)) {
    return;
  }
  const error = getSanitizedAssistantError(entry.message);
  return error === undefined ? undefined : { entryId: entry.id, error };
}

function lastResponse(manager: NativeHistory | LiveHistory, entryId?: string) {
  let latest: BranchEntry | undefined;
  let response: { id: string; text: string } | undefined;
  for (const entry of newestFirst(manager)) {
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    latest ??= entry;
    if (
      ["stop", "length"].includes(entry.message.stopReason) &&
      (entryId === undefined || entry.id === entryId)
    ) {
      const text = entry.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (entryId === undefined && !hasVisibleText(text)) {
        continue;
      }
      response = { id: entry.id, text };
      break;
    }
  }
  return { response, latestTurnError: latestTurnFailure(latest, entryId) };
}
/** Reads finalized native history only; no model invocation or synthesized response. */
export function readLastMessage(
  manager: NativeHistory | LiveHistory,
  session: SessionInfo,
  query: LastMessageQuery,
): LastMessageResult {
  const requested = query.offset ?? 0;
  const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  if (!isLastMessageQuery({ offset: requested, limit })) {
    return {
      error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
    };
  }
  const { response, latestTurnError } = lastResponse(manager, query.entryId);
  const errorMeta = latestTurnError ? { latestTurnError } : {};
  if (!response) {
    return query.entryId !== undefined
      ? { error: "Requested completed assistant response is not on the active session branch." }
      : { session, entryId: null, text: "", offset: 0, totalLength: 0, ...errorMeta };
  }
  const page = sliceUtf16Page(response.text, requested, limit);
  return {
    session,
    entryId: response.id,
    text: page.text,
    offset: page.offset,
    totalLength: response.text.length,
    ...(page.endOffset < response.text.length ? { nextOffset: page.endOffset } : {}),
    ...errorMeta,
  };
}
