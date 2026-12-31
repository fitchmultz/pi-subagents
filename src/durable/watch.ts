import type { WatchBaseline } from "./reporter.ts";
import type { Group } from "./state.ts";
import type {
  Doc,
  DocumentWatch,
  DurableContext,
  InboxItem,
  LiveRun,
  SubagentsDurablePrimitives,
} from "./types.ts";

type WatchRuntime = {
  readonly signal?: AbortSignal;
  watchDoc: <T extends object>(
    token: Doc<T>,
    conversationId: number,
    context: DurableContext,
  ) => Promise<DocumentWatch<T> | undefined>;
};

function isAborted(runtime: WatchRuntime, context: DurableContext): boolean {
  return runtime.signal?.aborted === true || context.abortSignal?.aborted === true;
}

function attachAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
  detach: (() => void)[],
  onAbort: () => void,
  onAlreadyAborted: () => void,
): void {
  for (const candidate of signals) {
    if (candidate === undefined) {
      continue;
    }
    if (candidate.aborted) {
      onAlreadyAborted();
    } else {
      candidate.addEventListener("abort", onAbort, { once: true });
      detach.push(() => candidate.removeEventListener("abort", onAbort));
    }
  }
}

export async function watchReporterChange(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc" | "InboxDoc">,
  groupDoc: Doc<Group>,
  runtime: WatchRuntime,
  ...args: [
    liveConversationId: number,
    groupConversationId: number,
    runId: number,
    baseline: WatchBaseline,
    context: DurableContext,
  ]
): Promise<boolean> {
  const [liveConversationId, groupConversationId, runId, baseline, context] = args;
  if (isAborted(runtime, context)) {
    return false;
  }
  const watches: {
    stop: () => Promise<unknown>;
    readonly closed: Promise<unknown>;
  }[] = [];
  const state = { ended: false, ignoreClosed: false };
  const hasEnded = () => state.ended || isAborted(runtime, context);
  const wake = Promise.withResolvers<undefined>();
  const signalWake = () => {
    state.ignoreClosed = true;
    wake.resolve(undefined);
  };
  const liveChanged = (value: Readonly<{ run?: LiveRun }>): boolean => {
    const run = value.run;
    if (run === undefined) {
      return true;
    }
    return (
      run.taskId !== baseline.live.taskId ||
      run.inputs.length !== baseline.live.inputs.length ||
      run.inputs.some((id, index) => id !== baseline.live.inputs[index]) ||
      run.yield?.answer !== baseline.live.yieldAnswer ||
      (run.yield?.tasks.length ?? 0) !== baseline.live.yieldTaskCount
    );
  };
  const groupChanged = (value: Readonly<Group>): boolean => {
    const run = value.runs[runId];
    if (run === undefined) {
      return true;
    }
    return run.status !== baseline.status || run.successor !== baseline.successor;
  };
  const inboxChanged = (value: Readonly<{ items: readonly InboxItem[] }>): boolean => {
    const expected = baseline.inbox;
    if (expected === undefined) {
      return true;
    }
    if (value.items.length !== expected.length) {
      return true;
    }
    return (
      value.items.some((item, index) => item.id !== expected[index]) ||
      baseline.reservations?.some(
        (id) => !value.items.some((item) => item.id === id && item.reserved !== undefined),
      ) === true
    );
  };
  const closedWatchers: Promise<unknown>[] = [];
  const onClosed = () => {
    if (state.ignoreClosed) {
      return true;
    }
    state.ended = true;
    signalWake();
    return true;
  };
  const trackWatch = <T extends object>(watch: DocumentWatch<T>): DocumentWatch<T> => {
    watches.push(watch);
    closedWatchers.push(watch.closed.then(onClosed, onClosed));
    return watch;
  };
  const stopWatches = async (awaitClosed = true) => {
    state.ignoreClosed = true;
    await Promise.allSettled(watches.map((watch) => watch.stop()));
    if (awaitClosed) {
      await Promise.all(closedWatchers);
    }
  };
  let watchLive!: DocumentWatch<{ run?: LiveRun }>;
  let watchGroup!: DocumentWatch<Group>;
  let watchInbox!: DocumentWatch<{ items: readonly InboxItem[] }>;
  try {
    const acquiredLive = await runtime.watchDoc(p.LiveDoc, liveConversationId, context);
    if (acquiredLive === undefined) {
      await stopWatches();
      return !hasEnded();
    }
    watchLive = trackWatch(acquiredLive);
    const acquiredGroup = await runtime.watchDoc(groupDoc, groupConversationId, context);
    if (acquiredGroup === undefined) {
      await stopWatches();
      return !hasEnded();
    }
    watchGroup = trackWatch(acquiredGroup);
    const acquiredInbox = await runtime.watchDoc(p.InboxDoc, liveConversationId, context);
    if (acquiredInbox === undefined) {
      await stopWatches();
      return !hasEnded();
    }
    watchInbox = trackWatch(acquiredInbox);
  } catch (error) {
    await stopWatches();
    throw error;
  }
  const changed =
    liveChanged(watchLive.value) ||
    groupChanged(watchGroup.value) ||
    inboxChanged(watchInbox.value);
  if (changed) {
    await stopWatches();
    return true;
  }
  if (hasEnded()) {
    await stopWatches();
    return false;
  }
  const detach: (() => void)[] = [];
  let failed = false;
  try {
    watchLive.start(async (call) => {
      if (call.kind === "failed" || liveChanged(call.value)) {
        signalWake();
      }
    });
    watchGroup.start(async (call) => {
      if (call.kind === "failed" || groupChanged(call.value)) {
        signalWake();
      }
    });
    watchInbox.start(async (call) => {
      if (call.kind === "failed" || inboxChanged(call.value)) {
        signalWake();
      }
    });
    attachAbortSignals([runtime.signal, context.abortSignal], detach, signalWake, () => {
      state.ended = true;
      signalWake();
    });
    await wake.promise;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    for (const off of detach) {
      off();
    }
    await stopWatches(!failed);
  }
  return !hasEnded();
}
