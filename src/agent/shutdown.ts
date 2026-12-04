import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stopAcknowledgedSchema, type Launch, type ProcessIdentity } from "./contracts.ts";
import { errorText } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import { alive, requestStop, signalProcess } from "./process.ts";
import { resolveActiveEscalation } from "./overseer-pause.ts";
import { conversation, launchAt, list, read, runDirectory } from "./storage.ts";
import { renderReceipt } from "./view.ts";

function actorDisposingSettledTurn(base: string, launch: Launch, actor: ProcessIdentity): boolean {
  const dir = conversation(base, launch);
  if (fs.existsSync(path.join(dir, `shutdown-${actor.token}.json`))) {
    return false;
  }
  const acknowledged = read(path.join(dir, "stop-acknowledged.json"), stopAcknowledgedSchema);
  if (acknowledged?.token !== actor.token) {
    return false;
  }
  return (
    acknowledged.id === undefined ||
    fs.existsSync(path.join(runDirectory(base, acknowledged.id), "result.json"))
  );
}

export function stopRun(
  base: string,
  launch: Launch,
  ctx: ExtensionContext | undefined,
  report: (message: string) => void,
): ReturnType<typeof renderReceipt> {
  const { targets: live, command: id } = requestStop(base, launch);
  // Only the live actor releases its pause on stop, after suppressing further model work.
  if (id === undefined) {
    resolveActiveEscalation(base, launch, "stopped");
  }
  if (live.length === 0) {
    notifyInventory(base, launch.id);
    return renderReceipt(base, launch, ctx, {
      stopAcknowledged: false,
      note: "No matching live actor or owned shell; process exit code remains unknown.",
    });
  }
  const actor = id === undefined ? undefined : live[0];
  const escalation = setTimeout(() => {
    try {
      for (const target of live) {
        if (target === actor && actorDisposingSettledTurn(base, launch, target)) {
          // Allow BrokerConnection.disconnect's 2000 ms close window to finish cleanly once the turn settled.
          const disposeEscalation = setTimeout(() => {
            try {
              signalProcess(target, "SIGKILL");
            } catch (error) {
              report(`Agent stop escalation ${launch.id}: ${errorText(error)}`);
            }
          }, 2500);
          disposeEscalation.unref();
          continue;
        }
        signalProcess(target, "SIGKILL");
      }
    } catch (error) {
      report(`Agent stop escalation ${launch.id}: ${errorText(error)}`);
    }
  }, 3000);
  escalation.unref();
  notifyInventory(base, launch.id);
  return renderReceipt(base, launch, ctx, {
    stopRequest: id,
    stopAcknowledged: false,
    note: "Stop requested; neither native admission nor process exit is implied.",
  });
}

export async function stopChildren(
  base: string,
  owner: string,
  report: (message: string) => void,
): Promise<void> {
  const roots = new Set<string>();
  const targets: ProcessIdentity[] = [];
  for (const id of list(base)) {
    try {
      const launch = launchAt(base, id, owner);
      if (!roots.has(launch.rootId)) {
        roots.add(launch.rootId);
        targets.push(
          ...requestStop(base, launch, (error) => {
            report(`Child shutdown ${id}: ${errorText(error)}`);
          }).targets,
        );
      }
    } catch (error) {
      report(`Child shutdown ${id}: ${errorText(error)}`);
    }
  }
  await waitForExit(targets, 5000);
  for (const target of targets) {
    try {
      signalProcess(target, "SIGKILL");
    } catch (error) {
      report(`Child shutdown ${target.pid}: ${errorText(error)}`);
    }
  }
  await waitForExit(targets, 1000);
  if (targets.some(alive)) {
    report("Child shutdown could not confirm every owned process exit.");
  }
}

async function waitForExit(targets: readonly ProcessIdentity[], timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && targets.some(alive)) {
    // Join actual process exit while native abort persists the interrupted turn.
    await delay(25);
  }
}
