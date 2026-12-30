import * as fs from "node:fs";
import * as path from "node:path";
import { errorMessage } from "../shared/unknown.ts";
import { localActorAlive } from "./actor-spawn.ts";
import type { Exit, Launch, Result } from "./contracts.ts";
import { exitReceipt, stoppingGeneration } from "./generation.ts";
import { actor, alive, observeAlive, type ActorIdentity } from "./process.ts";
import {
  conversation,
  inventoryFiles,
  latestSaved,
  runDirectory,
  savedLaunch,
  type InventoryReader,
} from "./storage.ts";

type ProcessState = "running" | "idle (warm-resident)" | "stopping" | "exited";

export interface ProcessView {
  live: boolean;
  state: ProcessState;
  exit: Exit | null;
  exitKnown: boolean;
}

interface ProcessOptions {
  readonly observed?: { identity: ActorIdentity | undefined; live?: boolean | undefined };
  readonly loaded?: ReadonlyMap<string, Launch> | undefined;
  readonly reader?: InventoryReader | undefined;
}
function processState(
  base: string,
  launch: Launch,
  result: Result | undefined,
  { loaded, reader }: ProcessOptions,
): ProcessState {
  try {
    const active = latestSaved(base, launch, loaded, reader?.metadata);
    const settled =
      (active.id === launch.id && result !== undefined) ||
      fs.existsSync(path.join(runDirectory(base, active.id), "result.json"));
    return settled ? "idle (warm-resident)" : "running";
  } catch {
    return "running";
  }
}

function observedLive(identity: ActorIdentity, observed?: boolean): boolean {
  return localActorAlive(identity) ?? observed ?? alive(identity);
}
export function processView(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: ProcessOptions = {},
): ProcessView {
  const identity = options.observed ? options.observed.identity : actor(base, launch);
  const exit = identity ? exitReceipt(identity.directory, identity) : undefined;
  const live =
    identity !== undefined && exit === undefined && observedLive(identity, options.observed?.live);
  let state: ProcessState = "exited";
  if (live) {
    state = stoppingGeneration(identity.directory, identity.token)
      ? "stopping"
      : processState(base, launch, result, options);
  }
  return {
    live,
    state,
    exit: exit ?? null,
    exitKnown: exit !== undefined,
  };
}

export function inspectProcess(
  base: string,
  launch: Launch,
  result: Result | undefined,
): { process: ProcessView; actorToken: string | undefined } {
  const identity = actor(base, launch);
  return {
    process: processView(base, launch, result, { observed: { identity } }),
    actorToken: identity?.token,
  };
}

function conversationRoot(
  base: string,
  rootId: string,
  fallback: Launch,
  byId: ReadonlyMap<string, Launch>,
): Launch {
  const listed = byId.get(rootId);
  if (listed !== undefined) {
    return listed;
  }
  try {
    return savedLaunch(base, rootId, fallback.owner);
  } catch {
    return fallback;
  }
}

// Retain published identities and exit receipts, never a liveness verdict.
const actors = inventoryFiles<ActorIdentity>();
const exits = inventoryFiles<Exit>();

type PreparedProcess =
  | { readonly kind: "resolved"; readonly view: ProcessView }
  | { readonly kind: "pending"; readonly root: Launch; readonly identity: ActorIdentity }
  | { readonly kind: "error"; readonly error: Error };

export interface ProcessObserver {
  readonly observe: (launch: Launch) => Promise<ProcessView>;
  readonly prefetch: (launches: readonly Launch[]) => Promise<void>;
  readonly token: (launch: Launch) => string | undefined;
}

export function processObserver(
  base: string,
  loaded: ReadonlyMap<string, Launch>,
  reader?: InventoryReader,
): ProcessObserver {
  const scope = reader?.scope ?? {};
  const actorFile = actors(scope);
  const exitFile = exits(scope);
  const prepared = new Map<string, PreparedProcess>();
  const tokens = new Map<string, string | undefined>();
  const processes = new Map<string, Promise<ProcessView>>();

  const prepare = (launch: Launch): PreparedProcess => {
    const existing = prepared.get(launch.rootId);
    if (existing !== undefined) {
      return existing;
    }
    let next: PreparedProcess;
    try {
      const root = conversationRoot(base, launch.rootId, launch, loaded);
      const file = path.join(conversation(base, root), "actor.lock", "process.json");
      const identity = actorFile(file, () => actor(base, root));
      tokens.set(launch.rootId, identity?.token);
      if (identity) {
        const exit = exitFile(path.join(identity.directory, `exit-${identity.token}.json`), () =>
          exitReceipt(identity.directory, identity),
        );
        if (exit?.pid === identity.pid) {
          next = {
            kind: "resolved",
            view: { live: false, state: "exited", exit: { ...exit }, exitKnown: true },
          };
        } else {
          const local = localActorAlive(identity);
          next =
            local !== undefined
              ? {
                  kind: "resolved",
                  view: processView(base, root, undefined, {
                    observed: { identity, live: local },
                    loaded,
                    reader,
                  }),
                }
              : { kind: "pending", root, identity };
        }
      } else {
        next = {
          kind: "resolved",
          view: processView(base, root, undefined, {
            observed: { identity: undefined, live: false },
            loaded,
            reader,
          }),
        };
      }
    } catch (error) {
      next = {
        kind: "error",
        error: error instanceof Error ? error : new Error(errorMessage(error)),
      };
    }
    prepared.set(launch.rootId, next);
    return next;
  };

  const prefetch = async (launches: readonly Launch[]): Promise<void> => {
    const batch: {
      readonly rootId: string;
      readonly root: Launch;
      readonly identity: ActorIdentity;
    }[] = [];
    const seen = new Set<string>();
    for (const launch of launches) {
      if (processes.has(launch.rootId) || seen.has(launch.rootId)) {
        continue;
      }
      seen.add(launch.rootId);
      const item = prepare(launch);
      if (item.kind === "resolved") {
        processes.set(launch.rootId, Promise.resolve(item.view));
      } else if (item.kind === "pending") {
        batch.push({ rootId: launch.rootId, root: item.root, identity: item.identity });
      }
    }
    if (batch.length === 0) {
      return;
    }
    try {
      const verdicts = await observeAlive(
        batch.map(({ identity }) => ({
          pid: identity.pid,
          identity: identity.identity,
          published: identity.published,
          ...(identity.clock === undefined ? {} : { clock: identity.clock }),
        })),
      );
      batch.forEach((entry, index) => {
        try {
          const live = verdicts[index] === true;
          processes.set(
            entry.rootId,
            Promise.resolve(
              processView(base, entry.root, undefined, {
                observed: { identity: entry.identity, live },
                loaded,
                reader,
              }),
            ),
          );
        } catch (error) {
          prepared.set(entry.rootId, {
            kind: "error",
            error: error instanceof Error ? error : new Error(errorMessage(error)),
          });
        }
      });
    } catch (error) {
      const failure: PreparedProcess = {
        kind: "error",
        error: error instanceof Error ? error : new Error(errorMessage(error)),
      };
      for (const entry of batch) {
        prepared.set(entry.rootId, failure);
      }
    }
  };

  const observe = async (launch: Launch): Promise<ProcessView> => {
    const cached = processes.get(launch.rootId);
    if (cached !== undefined) {
      return cached;
    }
    const item = prepare(launch);
    if (item.kind === "error") {
      throw item.error;
    }
    if (item.kind === "resolved") {
      const resolved = Promise.resolve(item.view);
      processes.set(launch.rootId, resolved);
      return resolved;
    }
    const promise = (async () => {
      const live = (await observeAlive([item.identity]))[0] === true;
      return processView(base, item.root, undefined, {
        observed: { identity: item.identity, live },
        loaded,
        reader,
      });
    })();
    processes.set(launch.rootId, promise);
    return promise;
  };

  return { observe, prefetch, token: (launch) => tokens.get(launch.rootId) };
}
