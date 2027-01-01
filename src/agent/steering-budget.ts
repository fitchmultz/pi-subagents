import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  getLatestCompactionEntry,
  type ExtensionAPI,
  type ExtensionContext,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord } from "../shared/unknown.ts";
import { confirmsReportConsumption } from "./reports.ts";

const channel = "pi-posthorse:steering-budget";
type Messages = readonly AgentMessage[];
type ContextModel = ExtensionContext["model"];
// Official Pi only takes the message; Fitch Pi can also price provider-specific media.
const estimateForModel: (
  message: AgentMessage,
  hiddenDeclarations?: ReadonlySet<string>,
  model?: ContextModel,
) => number = estimateTokens;
type Preview =
  | { readonly kind: "replace"; readonly tokens: number }
  | { readonly kind: "tail"; readonly delta: number };

type Decision =
  | { readonly kind: "ordinary" }
  | {
      readonly kind: "draft";
      readonly remainingTokens: number | undefined;
      readonly matches?: (summary: string, firstKeptEntryId: string | null) => boolean;
    };

interface Turn {
  readonly messageEntryId: string;
  readonly continuing: boolean;
  readonly pendingBytes: number;
  readonly pendingTokens: number;
  readonly model: ContextModel;
  readonly signal: AbortSignal | undefined;
  readonly preview: Preview | undefined;
}

export interface CommittedAdmission {
  readonly pricedBytes: number;
  readonly pending: Messages;
}

interface CommittedCompaction {
  readonly kind: "committed";
  readonly entryId: string;
  readonly remainingTokens: number | undefined;
  readonly pendingBytes: number;
  readonly signal: AbortSignal;
}

type Boundary =
  | { readonly kind: "live" }
  | { readonly kind: "changed" }
  | { readonly kind: "proposed"; readonly decision: Decision }
  | { readonly kind: "waiting"; readonly turn: Turn }
  | CommittedCompaction
  | (Turn & Decision);

function decision(payload: Record<string, unknown>): Decision {
  const { remainingTokens, boundary, matches } = payload;
  // Before tagged resets, only priced threshold drafts published a token count.
  const tokens =
    typeof remainingTokens === "number" &&
    Number.isSafeInteger(remainingTokens) &&
    remainingTokens >= 0
      ? remainingTokens
      : undefined;
  if (tokens === undefined && boundary !== "explicit" && boundary !== "threshold") {
    return { kind: "ordinary" };
  }
  if (typeof matches !== "function") {
    return { kind: "draft", remainingTokens: tokens };
  }
  return {
    kind: "draft",
    remainingTokens: tokens,
    matches: (summary, anchor) => Reflect.apply(matches, undefined, [summary, anchor]) === true,
  };
}

export function contextBudgetModel(
  context: ExtensionContext & { readonly getContextModel?: () => ContextModel },
): ContextModel {
  return context.getContextModel?.() ?? context.model;
}

export function projectedTokens(messages: Messages, model?: ContextModel): number {
  const system = getCurrentSystemMessage(messages);
  return messages.reduce(
    (total, message) =>
      total + (message.role === "system" ? 0 : estimateForModel(message, undefined, model)),
    system === undefined ? 0 : estimateForModel(system, undefined, model),
  );
}

/** A current assistant measurement still covers everything before its tool results. */
function preview(event: TurnEndEvent, model: ContextModel): Preview | undefined {
  const entries = event.entries.filter(({ type }) => type !== "custom");
  if (entries.length === 0) {
    return;
  }
  const { contextMessages, contextEntries } = event.context;
  if (
    entries.some(
      (entry) =>
        entry.type === "compaction" ||
        (entry.type === "context_edit" && !event.toolResultEntryIds.includes(entry.targetId)),
    )
  ) {
    return { kind: "replace", tokens: projectedTokens(contextMessages, model) };
  }
  const assistant = contextEntries.findLastIndex(
    (entry) => entry.sourceEntry.id === event.messageEntryId,
  );
  const before = event.toolResults.reduce(
    (sum, message) => sum + estimateForModel(message, undefined, model),
    0,
  );
  const after = contextEntries
    .slice(assistant + 1)
    .flatMap((entry) => entry.messages)
    .reduce((sum, message) => sum + estimateForModel(message, undefined, model), 0);
  return { kind: "tail", delta: after - before };
}

function currentProposal(event: TurnEndEvent, proposal: Decision): Decision {
  if (proposal.kind === "draft" && proposal.matches !== undefined) {
    const draft = event.entries.findLast((entry) => entry.type !== "custom");
    if (draft?.type !== "compaction" || !proposal.matches(draft.summary, draft.firstKeptEntryId)) {
      return { kind: "ordinary" };
    }
  }
  return proposal;
}

function isCompletionReport(
  message: AgentMessage,
): message is Extract<AgentMessage, { readonly role: "custom" }> & { readonly content: string } {
  return (
    message.role === "custom" &&
    message.customType === "agent-completion" &&
    typeof message.content === "string"
  );
}

function pendingReports(messages: Messages): number {
  let bytes = 0;
  for (const message of messages) {
    if (isCompletionReport(message)) {
      bytes += Buffer.byteLength(message.content);
    }
  }
  return bytes;
}

function pendingInputTokens(messages: Messages, model: ContextModel): number {
  return projectedTokens(
    messages.filter((message) => !isCompletionReport(message)),
    model,
  );
}

function unconsumedJournaledReports(context: ExtensionContext): number {
  const { entries } = context.sessionManager.buildSessionProjection();
  // An edit can omit the reply from replay without undoing its input receipt.
  const consumed = entries.findLastIndex(
    ({ sourceEntry }) =>
      sourceEntry.type === "message" && confirmsReportConsumption(sourceEntry.message),
  );
  return entries
    .slice(consumed + 1)
    .reduce((bytes, { messages }) => bytes + pendingReports(messages), 0);
}

function compactionLeaf({ sessionManager }: ExtensionContext) {
  let entry = sessionManager.getLeafEntry();
  while (entry?.type === "custom" && entry.parentId !== null) {
    entry = sessionManager.getEntry(entry.parentId);
  }
  return entry?.type === "compaction" ? entry : undefined;
}

function latestCompaction({ sessionManager }: ExtensionContext) {
  return getLatestCompactionEntry(getDeferredBranch(sessionManager));
}

/** One session's rendezvous between Pi's turn_end and Posthorse's synchronous decision. */
export class SteeringBudget {
  private unsubscribe: (() => void) | undefined;
  private publisherFollows = false;
  private boundary: Boundary = { kind: "live" };
  private runSignal: AbortSignal | undefined;
  private pendingMessages: Messages = [];

  startRun(signal: AbortSignal | undefined): void {
    this.runSignal = signal;
  }

  endRun(): void {
    this.runSignal = undefined;
    this.pendingMessages = [];
  }

  start(pi: ExtensionAPI, manager: ExtensionContext["sessionManager"], finish: () => void): void {
    this.close();
    const sessionId = manager.getSessionId();
    // An earlier publisher also proposes its turn_end decision first. Only a
    // later publisher needs to announce itself after this subscription.
    this.unsubscribe = pi.events.on(channel, (payload) => {
      if (!isRecord(payload) || payload["sessionId"] !== sessionId) {
        return;
      }
      const { type, messageEntryId, owns } = payload;
      if (type === "ready") {
        if (
          owns === undefined ||
          (typeof owns === "function" && Reflect.apply(owns, undefined, [manager]) === true)
        ) {
          this.publisherFollows = true;
        }
      } else if (type === "turn_end") {
        if (this.boundary.kind === "waiting") {
          this.accept(payload, this.boundary.turn, finish);
        } else if (
          this.boundary.kind === "live" &&
          (messageEntryId === undefined ||
            (typeof messageEntryId === "string" && manager.getEntry(messageEntryId) !== undefined))
        ) {
          this.boundary = { kind: "proposed", decision: decision(payload) };
        }
      }
    });
  }

  private accept(payload: Record<string, unknown>, turn: Turn, finish: () => void): void {
    const { messageEntryId, withPreview } = payload;
    if (
      turn.signal?.aborted === true ||
      (messageEntryId !== undefined && messageEntryId !== turn.messageEntryId)
    ) {
      return;
    }
    const proposal = decision(payload);
    // An identified producer with no preview saw no projecting drafts. An
    // intervening handler may have withdrawn the proposal we saw earlier.
    let view = messageEntryId === undefined ? turn.preview : undefined;
    if (proposal.kind === "ordinary" && typeof withPreview === "function") {
      // A handler between the two extensions may have changed the preview.
      // The producer lends Pi's event only for this synchronous calculation.
      const price = (event: TurnEndEvent): void => {
        if (event.messageEntryId === turn.messageEntryId) {
          view = preview(event, turn.model);
        }
      };
      Reflect.apply(withPreview, undefined, [price]);
    }
    this.boundary = { ...turn, ...proposal, preview: view };
    finish();
  }

  endTurn(event: TurnEndEvent, context: ExtensionContext, pending: boolean): boolean {
    this.pendingMessages = event.context.pendingMessages;
    const model = contextBudgetModel(context);
    const turn = {
      messageEntryId: event.messageEntryId,
      continuing: pending || event.continue || event.toolResults.length > 0,
      pendingBytes: pendingReports(this.pendingMessages),
      pendingTokens: pendingInputTokens(this.pendingMessages, model),
      model,
      signal: context.signal,
    };
    if (this.boundary.kind === "proposed") {
      const proposal = currentProposal(event, this.boundary.decision);
      this.boundary = {
        ...turn,
        ...proposal,
        preview: proposal.kind === "ordinary" ? preview(event, model) : undefined,
      };
      return true;
    }
    const input = { ...turn, preview: preview(event, model) };
    if (!this.publisherFollows) {
      this.boundary = { kind: "ordinary", ...input };
      return true;
    }
    this.boundary = { kind: "waiting", turn: input };
    return false;
  }

  get current(): Boundary {
    return this.boundary;
  }

  commitCompaction(
    context: ExtensionContext,
    pending: Messages | undefined,
    price: (pending: Messages) => number | undefined,
    checkJournaled = false,
  ): CommittedAdmission | undefined {
    const { signal } = context;
    // A low-level run already owns the next request. Otherwise wait for Pi to
    // start it, so a terminal cut cannot create a continuation by steering.
    if (signal === undefined || signal.aborted || this.runSignal !== signal) {
      return;
    }
    const entry = latestCompaction(context);
    if (entry === null) {
      return;
    }
    const input = pending ?? this.pendingMessages;
    const journaledBytes = checkJournaled ? unconsumedJournaledReports(context) : 0;
    const pricedBytes = journaledBytes + pendingReports(input);
    this.boundary = {
      kind: "committed",
      entryId: entry.id,
      remainingTokens: price(input),
      pendingBytes: pricedBytes,
      signal,
    };
    return { pricedBytes, pending: input };
  }

  startTurn(context: ExtensionContext): void {
    // At request preflight, selected steering is already priced in the branch.
    this.pendingMessages = [];
    // Usage remains unknown until Pi gets a response in the new window.
    if (this.boundary.kind === "committed") {
      if (latestCompaction(context)?.id !== this.boundary.entryId) {
        this.boundary = { kind: "changed" };
      }
      return;
    }
    if (this.boundary.kind !== "draft") {
      this.boundary =
        this.boundary.kind === "ordinary" && this.boundary.preview?.kind === "replace"
          ? { kind: "changed" }
          : { kind: "live" };
      return;
    }
    const entry = compactionLeaf(context);
    if (
      entry === undefined ||
      this.boundary.matches?.(
        entry.summary,
        entry.firstKeptEntryId === entry.id ? null : entry.firstKeptEntryId,
      ) === false
    ) {
      this.boundary = { kind: "changed" };
    }
  }

  clear(): void {
    this.pendingMessages = [];
    this.boundary = { kind: "live" };
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.publisherFollows = false;
    this.endRun();
    this.clear();
  }
}
