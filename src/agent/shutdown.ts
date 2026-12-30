import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { STOP_ESCALATION_TIMEOUT_MS, type Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import { OwnershipLock } from "./ownership-lock.ts";
import { isRecord } from "../shared/unknown.ts";
import {
  hasShutdownWork,
  observeAlive,
  requestStop,
  signalProcess,
  type ActorIdentity,
  type OwnedProcess,
} from "./process.ts";
import { hasSavedLaunch, list, runDirectories, savedLaunch } from "./storage.ts";

export function stopRun(
  base: string,
  launch: Launch,
  report: (message: string) => void,
): ReturnType<typeof requestStop> {
  const stop = requestStop(base, launch);
  if (stop.targets.length > 0) {
    const escalation = setTimeout(() => {
      for (const target of stop.targets) {
        try {
          signalProcess(target, "SIGKILL");
        } catch (error) {
          report(`Agent stop escalation ${launch.id}: ${errorText(error)}`);
        }
      }
    }, STOP_ESCALATION_TIMEOUT_MS);
    escalation.unref();
  }
  notifyInventory(base, launch.id);
  return stop;
}

function isLockBusy(error: unknown): boolean {
  return error instanceof Error && isRecord(error.cause) && error.cause["errcode"] === 5;
}

async function underOwnershipLock<T>(
  base: string,
  operation: () => T,
  canContinue: () => boolean,
): Promise<T | undefined> {
  for (;;) {
    let lock: OwnershipLock;
    try {
      lock = new OwnershipLock(base);
    } catch (error) {
      if (!isLockBusy(error)) {
        throw error;
      }
      if (!canContinue()) {
        return undefined;
      }
      await delay(25);
      continue;
    }
    try {
      return canContinue() ? operation() : undefined;
    } finally {
      lock.close();
    }
  }
}

export async function stopChildren(
  base: string,
  owner: string,
  report: (message: string) => void,
  canContinue?: () => boolean,
): Promise<void> {
  const runPhase = <T>(operation: () => T): Promise<T | undefined> =>
    canContinue === undefined
      ? Promise.resolve(operation())
      : underOwnershipLock(base, operation, canContinue);
  const phase1 = await runPhase(() => {
    const unresolved = new Set<string>();
    const failedLaunches = new Map<string, { error: unknown; missing: boolean }>();
    const targets: ReturnType<typeof requestStop>["targets"] = [];
    const cooperativeActors: ActorIdentity[] = [];
    const stopRoot = (launch: Launch) => {
      const stop = requestStop(base, launch, (error) => {
        report(`Child shutdown ${launch.id}: ${errorText(error)}`);
      });
      targets.push(...stop.targets);
      if (stop.cooperativeActor !== undefined) {
        cooperativeActors.push(stop.cooperativeActor);
      }
    };
    for (const id of runDirectories(base)) {
      let missingLaunch = false;
      try {
        if (!hasShutdownWork(path.join(base, id))) {
          continue;
        }
        unresolved.add(id);
        missingLaunch = !hasSavedLaunch(base, id);
        const launch = savedLaunch(base, id, owner);
        if (launch.rootId === id) {
          unresolved.delete(id);
          stopRoot(launch);
        }
      } catch (error) {
        if (unresolved.has(id)) {
          failedLaunches.set(id, { error, missing: missingLaunch });
        } else {
          report(`Child shutdown ${id}: ${errorText(error)}`);
        }
      }
    }
    if (unresolved.size > 0) {
      // A surviving continuation can still prove ownership when its root launch was lost.
      for (const id of list(base)) {
        if (unresolved.size === 0) {
          break;
        }
        if (failedLaunches.has(id)) {
          continue;
        }
        try {
          const launch = savedLaunch(base, id, owner);
          if (unresolved.delete(launch.rootId)) {
            stopRoot(launch);
          }
        } catch (error) {
          report(`Child shutdown ${id}: ${errorText(error)}`);
        }
      }
    }
    for (const [id, failure] of failedLaunches) {
      if (!failure.missing || unresolved.has(id)) {
        report(`Child shutdown ${id}: ${errorText(failure.error)}`);
      }
    }
    return { targets, cooperativeActors };
  });
  if (phase1 === undefined) {
    return;
  }
  const { targets, cooperativeActors } = phase1;
  const owned = [...targets, ...cooperativeActors];
  const remaining = await waitForExit(owned, STOP_ESCALATION_TIMEOUT_MS, canContinue);
  if (remaining.length === 0) {
    return;
  }
  const liveTargets = targets.filter((target) => remaining.includes(target));
  const killed = await runPhase(() => {
    for (const target of liveTargets) {
      try {
        signalProcess(target, "SIGKILL");
      } catch (error) {
        report(`Child shutdown ${target.pid}: ${errorText(error)}`);
      }
    }
    return true;
  });
  if (killed !== true) {
    return;
  }
  const unconfirmed = await waitForExit(remaining, 1000, canContinue);
  if (unconfirmed.length > 0 && (canContinue?.() ?? true)) {
    report("Child shutdown could not confirm every owned process exit.");
  }
}

async function waitForExit(
  targets: readonly (OwnedProcess | ActorIdentity)[],
  timeout: number,
  canContinue: () => boolean = () => true,
): Promise<(OwnedProcess | ActorIdentity)[]> {
  const deadline = Date.now() + timeout;
  const stillOwned = async (claims: typeof targets) => {
    const observed = await observeAlive(claims);
    return claims.filter((_, index) => observed[index] !== false);
  };
  let remaining = await stillOwned(targets);
  while (remaining.length > 0 && Date.now() < deadline && canContinue()) {
    // Join actual process exit while native abort persists the interrupted turn.
    await delay(25);
    remaining = await stillOwned(remaining);
  }
  return remaining;
}
