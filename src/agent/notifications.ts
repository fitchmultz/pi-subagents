import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { releasesAttachment, type AttachmentState } from "./attachment.ts";
import { completionReceipts, ownedCompletion } from "./receipts.ts";
import {
  interruption,
  notification,
  notificationHeader,
  type Completion,
} from "./completion-notice.ts";
import { allocateCompletionBudgets, type WaveBudget } from "./completion-budget.ts";
import {
  loadCompletionResult,
  recordPartialFailure,
  scanInventory,
  type FailureTracker,
  type InactiveRuns,
  type PartialScan,
} from "./notification-inventory.ts";
import {
  settledRuns,
  type ActorObservation,
  type Completed,
  type Loaded,
  type PendingRun,
} from "./notification-scan-cache.ts";
import { attachmentSchema, type Launch, type Result } from "./contracts.ts";
import { read, runDirectories, runDirectory } from "./storage.ts";
import type { ActorIdentity } from "./process.ts";

const ADMISSIONS_KEY = Symbol.for("@fitchmultz/pi-subagents/admissions");
type NoticeMessage = Completion["message"];
export type PendingCustomMessage = Readonly<Pick<NoticeMessage, "customType" | "details">>;
type Admissions = Map<string, NoticeMessage | undefined>;

function queuedAdmissions(): Admissions {
  const store: typeof globalThis & { [ADMISSIONS_KEY]?: Admissions | Set<string> } = globalThis;
  const existing = store[ADMISSIONS_KEY];
  if (existing instanceof Map) {
    return existing;
  }
  const queued: Admissions = new Map(Array.from(existing ?? [], (key) => [key, undefined]));
  store[ADMISSIONS_KEY] = queued;
  return queued;
}
const admissions = queuedAdmissions();
export function hold(owner: string, id: string, message?: NoticeMessage): void {
  admissions.set(`${owner}/${id}`, message);
}
export function release(owner: string, id: string): void {
  admissions.delete(`${owner}/${id}`);
}

export interface ReceiptSource {
  readonly where: "file" | "memory";
  readonly completions: () => ReadonlyMap<string, string | undefined>;
}

function resolveReceiptSource(
  source: Pick<ExtensionContext, "sessionManager"> | ReceiptSource,
  owner: string,
): ReceiptSource {
  if ("where" in source) {
    return source;
  }
  const { sessionManager } = source;
  return {
    where: sessionManager.getSessionFile() === undefined ? "memory" : "file",
    completions: () => completionReceipts(sessionManager, owner),
  };
}

type DeliveryDecision =
  | { readonly kind: "published"; readonly where: "file" | "memory" }
  | { readonly kind: "held" | "deliverable" };

function deliveryDecision(receipt: "file" | "memory" | undefined, held: boolean): DeliveryDecision {
  return receipt === undefined
    ? { kind: held ? "held" : "deliverable" }
    : { kind: "published", where: receipt };
}

export function completionDelivery(
  owner: string,
  id: string,
  receipt: "file" | "memory" | undefined,
): DeliveryDecision {
  return deliveryDecision(receipt, admissions.has(`${owner}/${id}`));
}

function ownsAdmissions(state: AttachmentState): boolean {
  if (state.kind === "detached") {
    return false;
  }
  const current = read(path.join(state.binding.base, "attachment.json"), attachmentSchema);
  if (state.kind === "attached") {
    return current?.attached === true && current.generation === state.generation;
  }
  return current?.attached !== true || releasesAttachment(state, current);
}

interface AbortedDelivery {
  readonly pi: ExtensionAPI;
  readonly context: ExtensionContext;
  readonly pendingCustomMessages: readonly PendingCustomMessage[];
}

function deferWithdrawn(owner: string, { pi, context, pendingCustomMessages }: AbortedDelivery) {
  const retained = new Set(
    pendingCustomMessages.flatMap((message) =>
      message.customType === "agent-completion" && ownedCompletion(message.details, owner)
        ? [message.details.id]
        : [],
    ),
  );
  let receipts: ReturnType<typeof completionReceipts> | undefined;
  return (id: string, message: NoticeMessage | undefined): boolean => {
    if (retained.has(id)) {
      return true;
    }
    if (message === undefined) {
      return false;
    }
    receipts ??= completionReceipts(context.sessionManager, owner);
    if (receipts.has(id)) {
      return false;
    }
    // Move the already budgeted report to the next genuine run without opening one.
    pi.sendMessage(message, { deliverAs: "nextTurn", triggerTurn: false });
    return true;
  };
}

export function settle(
  owner: string,
  pending: boolean,
  state?: AttachmentState,
  aborted?: AbortedDelivery,
): boolean {
  if (pending) {
    return false;
  }
  let released = false;
  let owns: boolean | undefined;
  const prefix = `${owner}/`;
  const defer = aborted === undefined ? undefined : deferWithdrawn(owner, aborted);
  for (const [key, message] of admissions) {
    if (key.startsWith(prefix)) {
      // A replacement SDK runtime can start before the old one finishes its turn or quits.
      owns ??= state === undefined || ownsAdmissions(state);
      if (!owns) {
        return false;
      }
      if (defer?.(key.slice(prefix.length), message) !== true) {
        admissions.delete(key);
        released = true;
      }
    }
  }
  return released;
}

export function published(ctx: ExtensionContext, launch: Launch): string | undefined {
  return completionReceipts(ctx.sessionManager, launch.owner).get(launch.id);
}

export type { Completion };

function noticeContentBytes(notice: Completion): number {
  const { content } = notice.message;
  return typeof content === "string"
    ? Buffer.byteLength(content, "utf8")
    : (notice.inlineBytes ?? 0);
}

export function deliver(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  notices: readonly Completion[],
  dispatched?: (contentBytes: number, id: string, triggerTurn: boolean) => void,
  active?: () => boolean,
): void {
  const idle = ctx.isIdle();
  for (const [index, notice] of notices.entries()) {
    if (active !== undefined && !active()) {
      break;
    }
    // Wake once with the whole batch when idle. While busy, steer every notice.
    const triggerTurn = !idle || index === notices.length - 1;
    hold(notice.owner, notice.id, notice.message);
    try {
      pi.sendMessage(notice.message, { triggerTurn, deliverAs: "steer" });
    } catch (error) {
      release(notice.owner, notice.id);
      throw error;
    }
    if (active === undefined || active()) {
      dispatched?.(noticeContentBytes(notice), notice.id, triggerTurn);
    }
  }
}

type PreparedNotice =
  | { readonly kind: "interrupted"; readonly notice: Completion; readonly totalBytes: number }
  | {
      readonly kind: "result";
      readonly runId: string;
      readonly loaded: Loaded & { readonly result: Result };
      readonly file: string;
      readonly size: number | undefined;
      readonly header: string;
      readonly headerBytes: number;
      readonly totalBytes: number;
    };

interface NoticeContext {
  readonly base: string;
  readonly owner: string;
  readonly cacheKey: string;
  readonly paths: Map<string, ReadonlySet<string>>;
  readonly tracker: FailureTracker;
}

function prepareNotice(run: Completed, context: NoticeContext): PreparedNotice | undefined {
  const { base, owner, cacheKey, paths, tracker } = context;
  if ("interrupted" in run) {
    const notice = interruption(run.interrupted);
    return { kind: "interrupted", notice, totalBytes: noticeContentBytes(notice) };
  }
  try {
    const loaded = run.loaded ?? loadCompletionResult(base, run.id, owner);
    if (loaded.result === undefined) {
      settledRuns.get(cacheKey)?.delete(run.id);
      recordPartialFailure(
        tracker,
        base,
        paths,
        run.id,
        new Error(`Cached settled run ${run.id} is missing result.json.`),
        { forceRetry: true },
      );
      return;
    }
    const file = path.join(runDirectory(base, run.id), "output.txt");
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
    const header = notificationHeader(loaded.launch, loaded.result, size);
    const headerBytes = Buffer.byteLength(header, "utf8");
    return {
      kind: "result",
      runId: run.id,
      loaded: { ...loaded, result: loaded.result },
      file,
      size,
      header,
      headerBytes,
      totalBytes: headerBytes + (size ?? 0),
    };
  } catch (error) {
    if (run.loaded === undefined) {
      settledRuns.get(cacheKey)?.delete(run.id);
    }
    recordPartialFailure(tracker, base, paths, run.id, error, { includeOutput: true });
    return undefined;
  }
}

function tryBuildNotice(
  item: PreparedNotice,
  allocated: number,
  context: {
    readonly base: string;
    readonly paths: Map<string, ReadonlySet<string>>;
    readonly tracker: FailureTracker;
  },
): Completion | undefined {
  if (item.kind === "interrupted") {
    return item.notice;
  }
  try {
    const budget = Math.max(0, allocated - item.headerBytes);
    return notification(item.loaded.launch, item.loaded.result, {
      file: item.file,
      size: item.size,
      budget,
      header: item.header,
    });
  } catch (error) {
    recordPartialFailure(context.tracker, context.base, context.paths, item.runId, error, {
      includeOutput: true,
    });
    return undefined;
  }
}

function buildWaveNotices(
  deliverable: readonly Completed[],
  waveBudget: WaveBudget | undefined,
  context: NoticeContext,
): { readonly notices: Completion[]; readonly deferredCount: number } {
  if (deliverable.length === 0) {
    return { notices: [], deferredCount: 0 };
  }
  const notices: Completion[] = [];
  let cursor = 0;
  let spent = 0;
  let remainingAvailable = waveBudget?.availableBytes ?? Infinity;
  if (remainingAvailable === "defer") {
    return { notices, deferredCount: deliverable.length };
  }
  for (const run of deliverable) {
    const item = prepareNotice(run, context);
    if (item === undefined) {
      cursor += 1;
      continue;
    }
    const currentBudget: WaveBudget | undefined =
      waveBudget === undefined
        ? undefined
        : {
            availableBytes: remainingAvailable,
            hasReports: waveBudget.hasReports || spent > 0,
          };
    const [allocated] = allocateCompletionBudgets([item.totalBytes], currentBudget);
    if (allocated === undefined) {
      break;
    }
    cursor += 1;
    const built = tryBuildNotice(item, allocated, context);
    if (built !== undefined) {
      notices.push(built);
      spent += allocated;
      remainingAvailable = Math.max(0, remainingAvailable - allocated);
    }
  }
  const deferredCount = deliverable.length - cursor;
  appendQueueHint(notices, deferredCount);
  return { notices, deferredCount };
}

export interface CompletionInventory {
  readonly kind: "complete";
  readonly unfinished: readonly Launch[];
  readonly completedIds: ReadonlySet<string>;
}
interface Reconciliation {
  readonly notices: readonly Completion[];
  readonly deferredCount: number;
  readonly active: readonly Launch[];
  readonly remoteActors: readonly ActorIdentity[];
  readonly retainedActors: Map<string, ActorObservation>;
  /** A run can switch between waiting on its result and its accounting journal. */
  readonly awaitedRunIds: ReadonlySet<string>;
  readonly paths: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pending: ReadonlyMap<string, PendingRun>;
  readonly inactive: InactiveRuns;
  readonly outcome: CompletionInventory | PartialScan;
}
export function notifications(
  source: Pick<ExtensionContext, "sessionManager"> | ReceiptSource,
  base: string,
  owner: string,
  {
    observedActors,
    waveBudget,
    dirtyRunIds,
    ids = runDirectories(base),
    pending,
    inactive,
    deferNotices = false,
  }: {
    readonly observedActors?: ReadonlyMap<string, ActorObservation>;
    readonly waveBudget?: WaveBudget | undefined;
    readonly dirtyRunIds?: ReadonlySet<string> | undefined;
    readonly ids?: Iterable<string>;
    readonly pending?: ReadonlyMap<string, PendingRun>;
    readonly inactive?: InactiveRuns;
    readonly deferNotices?: boolean | undefined;
  } = {},
): Reconciliation {
  const receiptSource = resolveReceiptSource(source, owner);
  const paths = new Map<string, ReadonlySet<string>>();
  const unfinished: Launch[] = [];
  const cacheKey = JSON.stringify([base, owner]);
  const tracker: FailureTracker = {
    failure: undefined,
    retryRunIds: new Set(),
    failedRunIds: new Set(),
    unfinished,
  };
  const inventory = scanInventory(
    ids,
    { base, owner, observedActors, dirtyRunIds },
    tracker,
    cacheKey,
    { pending, inactive },
    paths,
  );
  const { runs } = inventory;
  const receipts = runs.length === 0 ? undefined : receiptSource.completions();
  const deliverable = runs.filter((run) => {
    const where = receipts?.has(run.id) === true ? receiptSource.where : undefined;
    const state = completionDelivery(owner, run.id, where);
    if (state.kind === "published") {
      release(owner, run.id);
    }
    return state.kind === "deliverable";
  });
  let notices: Completion[] = [];
  let deferredCount = deliverable.length;
  if (!deferNotices) {
    deliverable.sort((a, b) => {
      if (a.endedAt !== b.endedAt) {
        return a.endedAt - b.endedAt;
      }
      return a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);
    });
    const wave = buildWaveNotices(deliverable, waveBudget, {
      base,
      owner,
      cacheKey,
      paths,
      tracker,
    });
    notices = wave.notices;
    deferredCount = wave.deferredCount;
  }
  return {
    notices,
    deferredCount,
    active: inventory.active,
    awaitedRunIds: inventory.awaitedRunIds,
    paths,
    pending: inventory.pending,
    inactive: inventory.inactive,
    remoteActors: inventory.remoteActors,
    retainedActors: inventory.retainedActors,
    outcome: tracker.failure ?? {
      kind: "complete",
      unfinished,
      completedIds: new Set(runs.map((run) => run.id)),
    },
  };
}

function appendQueueHint(notices: Completion[], deferredCount: number): void {
  const last = notices.at(-1)?.message;
  if (
    deferredCount > 0 &&
    last?.customType === "agent-completion" &&
    typeof last.content === "string"
  ) {
    last.content += `\n[${deferredCount} more completed run${deferredCount === 1 ? "" : "s"} queued; remaining reports will deliver automatically on the next turn.]`;
  }
}
