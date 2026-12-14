import { setTimeout as delay } from "node:timers/promises";
import { STOP_ESCALATION_TIMEOUT_MS, type Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import {
  alive,
  requestStop,
  signalProcess,
  type ActorIdentity,
  type OwnedProcess,
} from "./process.ts";
import { resolveActiveEscalation } from "./overseer-pause.ts";
import { conversation, launchAt, list } from "./storage.ts";
import { DirectoryWatch } from "./wake.ts";

function scheduleStopEscalation(
  base: string,
  launch: Launch,
  targets: readonly (OwnedProcess | ActorIdentity)[],
  report: (message: string) => void,
): void {
  if (!targets.some(alive)) {
    return;
  }
  let done = false;
  const clear = (): void => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(escalation);
    clearInterval(poll);
    watch.close();
  };
  const checkExited = (): void => {
    if (!done && !targets.some(alive)) {
      clear();
    }
  };
  const watch = new DirectoryWatch(
    conversation(base, launch),
    (file) => file === null || file.startsWith("shutdown-") || file === "result.json",
    checkExited,
  );
  watch.ensure();
  const poll = setInterval(checkExited, 250);
  poll.unref();
  const escalation = setTimeout(() => {
    clear();
    try {
      for (const target of targets) {
        signalProcess(target, "SIGKILL");
      }
    } catch (error) {
      report(`Agent stop escalation ${launch.id}: ${errorText(error)}`);
    }
  }, STOP_ESCALATION_TIMEOUT_MS);
  escalation.unref();
}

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
    scheduleStopEscalation(base, launch, stop.targets, report);
  }
  notifyInventory(base, launch.id);
  return stop;
}

export async function stopChildren(
  base: string,
  owner: string,
  report: (message: string) => void,
): Promise<void> {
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
  const owned = [...targets, ...cooperativeActors];
  await waitForExit(owned, STOP_ESCALATION_TIMEOUT_MS);
  for (const target of targets) {
    try {
      signalProcess(target, "SIGKILL");
    } catch (error) {
      report(`Child shutdown ${target.pid}: ${errorText(error)}`);
    }
  }
  await waitForExit(owned, 1000);
  if (owned.some(alive)) {
    report("Child shutdown could not confirm every owned process exit.");
  }
}

async function waitForExit(
  targets: readonly (OwnedProcess | ActorIdentity)[],
  timeout: number,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && targets.some(alive)) {
    // Join actual process exit while native abort persists the interrupted turn.
    await delay(25);
  }
}
