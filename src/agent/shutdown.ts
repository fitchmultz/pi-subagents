import { setTimeout as delay } from "node:timers/promises";
import { STOP_ESCALATION_TIMEOUT_MS, type Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import { OwnershipLock } from "./ownership-lock.ts";
import { isRecord } from "../shared/unknown.ts";
import {
  alive,
  requestStop,
  signalProcess,
  type ActorIdentity,
  type OwnedProcess,
} from "./process.ts";
import { resolveActiveEscalation } from "./overseer-pause.ts";
import { launchAt, list } from "./storage.ts";

export function stopRun(
  base: string,
  launch: Launch,
  report: (message: string) => void,
): ReturnType<typeof requestStop> {
  const stop = requestStop(base, launch);
  // Only the live actor releases its pause on stop, after suppressing further model work.
  if (stop.command === undefined) {
    resolveActiveEscalation(base, launch, "stopped");
  }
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
  return error instanceof Error && isRecord(error.cause) && error.cause.errcode === 5;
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
    const roots = new Set<string>();
    const targets: ReturnType<typeof requestStop>["targets"] = [];
    const cooperativeActors: ActorIdentity[] = [];
    for (const id of list(base)) {
      try {
        const launch = launchAt(base, id, owner);
        if (roots.has(launch.rootId)) {
          continue;
        }
        roots.add(launch.rootId);
        const stop = requestStop(base, launch, (error) => {
          report(`Child shutdown ${id}: ${errorText(error)}`);
        });
        targets.push(...stop.targets);
        if (stop.cooperativeActor !== undefined) {
          cooperativeActors.push(stop.cooperativeActor);
        }
      } catch (error) {
        report(`Child shutdown ${id}: ${errorText(error)}`);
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
  const unconfirmed = await waitForExit(remaining, 1000);
  if (unconfirmed.length > 0) {
    report("Child shutdown could not confirm every owned process exit.");
  }
}

async function waitForExit(
  targets: readonly (OwnedProcess | ActorIdentity)[],
  timeout: number,
  canContinue: () => boolean = () => true,
): Promise<(OwnedProcess | ActorIdentity)[]> {
  const deadline = Date.now() + timeout;
  let remaining = targets.filter(alive);
  while (remaining.length > 0 && Date.now() < deadline && canContinue()) {
    // Join actual process exit while native abort persists the interrupted turn.
    await delay(25);
    remaining = remaining.filter(alive);
  }
  return remaining;
}
