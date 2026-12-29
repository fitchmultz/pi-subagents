import type { WatchBaseline } from "./reporter.ts";
import type { Group } from "./state.ts";
import type {
  Doc,
  DocumentWatch,
  DurableContext,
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
  const watches: {
    stop: () => Promise<unknown>;
    readonly closed: Promise<unknown>;
  }[] = [];
  let ended = false;
  let ignoreClosed = false;
  const wake = Promise.withResolvers<undefined>();
  const signalWake = () => {
    ignoreClosed = true;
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
  const inboxChanged = (
    value: Readonly<{ items: readonly { readonly id: number }[] }>,
  ): boolean => {
    const expected = baseline.inbox;
    if (expected === undefined) {
      return true;
    }
    if (value.items.length !== expected.length) {
      return true;
    }
    return value.items.some((item, index) => item.id !== expected[index]);
  };
  const stopWatches = async () => {
    ignoreClosed = true;
    await Promise.allSettled(watches.map((watch) => watch.stop()));
  };
  let watchLive!: DocumentWatch<{ run?: LiveRun }>;
  let watchGroup!: DocumentWatch<Group>;
  let watchInbox!: DocumentWatch<{ items: readonly { readonly id: number }[] }>;
  try {
    const acquiredLive = await runtime.watchDoc(p.LiveDoc, liveConversationId, context);
    if (acquiredLive === undefined) {
      return true;
    }
    watchLive = acquiredLive;
    watches.push(watchLive);
    const acquiredGroup = await runtime.watchDoc(groupDoc, groupConversationId, context);
    if (acquiredGroup === undefined) {
      await stopWatches();
      return true;
    }
    watchGroup = acquiredGroup;
    watches.push(watchGroup);
    const acquiredInbox = await runtime.watchDoc(p.InboxDoc, liveConversationId, context);
    if (acquiredInbox === undefined) {
      await stopWatches();
      return true;
    }
    watchInbox = acquiredInbox;
    watches.push(watchInbox);
  } catch (error) {
    await stopWatches();
    throw error;
  }
  if (
    liveChanged(watchLive.value) ||
    groupChanged(watchGroup.value) ||
    inboxChanged(watchInbox.value)
  ) {
    await stopWatches();
    return true;
  }
  const closedWatchers: Promise<unknown>[] = [];
  const observeClosed = (watch: { readonly closed: Promise<unknown> }) => {
    closedWatchers.push(
      watch.closed.then(() => {
        if (ignoreClosed) {
          return true;
        }
        ended = true;
        signalWake();
        return true;
      }),
    );
  };
  observeClosed(watchLive);
  observeClosed(watchGroup);
  observeClosed(watchInbox);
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
  const signal = runtime.signal;
  const phaseSignal = context.abortSignal;
  const detach: (() => void)[] = [];
  for (const candidate of [signal, phaseSignal].filter(
    (value): value is AbortSignal => value !== undefined,
  )) {
    if (candidate.aborted) {
      ended = true;
      signalWake();
    } else {
      candidate.addEventListener("abort", signalWake, { once: true });
      detach.push(() => candidate.removeEventListener("abort", signalWake));
    }
  }
  await wake.promise;
  for (const off of detach) {
    off();
  }
  await stopWatches();
  await Promise.all(closedWatchers);
  return !(ended || signal?.aborted === true || phaseSignal?.aborted === true);
}
