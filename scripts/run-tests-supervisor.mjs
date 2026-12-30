#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  attachChildProcessLifecycle,
  isChildTreeAlive,
  trySignalChildTree,
} from "../src/shared/post-exit-stdio-guard.ts";
import { tempRootParent } from "./fork-host.mjs";

function isConnected() {
  return process.connected;
}

if (!isConnected()) {
  process.exit(0);
}
const args = process.argv.slice(2);
const env = { ...process.env };
delete env["PI_CODING_AGENT_DIR"];
delete env["CODEX_HOME"];
for (const key of Object.keys(env)) {
  if (key.startsWith("XDG_")) {
    delete env[key];
  }
}
const tempRoot = mkdtempSync(join(tempRootParent(), "run-"));
env["PI_SUBAGENTS_TEST_SUITE_HOME"] = tempRoot;
env["PI_INTERCOM_RUNTIME_DIR"] = join(tempRoot, "ic");
env["HOME"] = tempRoot;

const owner = { lost: false };
const ownerLost = () => owner.lost;
const child = spawn(process.execPath, args, {
  stdio: "inherit",
  env,
  detached: process.platform !== "win32",
});
const lifecycle = attachChildProcessLifecycle(child);
const killTree = () => {
  if (child.pid !== undefined) {
    trySignalChildTree(child, "SIGKILL");
  }
};
const onOwnerLoss = () => {
  owner.lost = true;
  killTree();
};
/** @type {NodeJS.Signals | undefined} */
let received;
const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
  if (received === undefined) {
    received = signal;
    lifecycle.terminate();
  } else {
    killTree();
  }
};
const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
for (const signal of signals) {
  process.on(signal, onSignal);
}

/** @param {{ action: "started", childPid: number | undefined, tempRoot: string } | { action: "exited", stopped: boolean } | { action: "cleaned" }} message */
function send(message) {
  return new Promise((resolve) => {
    if (!isConnected() || process.send === undefined) {
      onOwnerLoss();
      resolve(undefined);
      return;
    }
    try {
      process.send(message, (error) => {
        if (error !== null) {
          onOwnerLoss();
        }
        resolve(undefined);
      });
    } catch {
      onOwnerLoss();
      resolve(undefined);
    }
  });
}
process.once("disconnect", onOwnerLoss);
const started = send({ action: "started", childPid: child.pid, tempRoot });
process.on("message", (message) => {
  if (
    typeof message === "object" &&
    message !== null &&
    "action" in message &&
    message.action === "terminate"
  ) {
    lifecycle.terminate();
  }
});
if (!isConnected()) {
  onOwnerLoss();
}

/** @type {unknown} */
let closeError;
try {
  await Promise.all([started, once(child, "close")]);
  await send({ action: "exited", stopped: lifecycle.stopping });
} catch (error) {
  closeError = error;
}
const killStoppedTree = () => {
  if (!(lifecycle.stopping || ownerLost() || !isConnected())) {
    return;
  }
  if (!isConnected()) {
    owner.lost = true;
  }
  killTree();
};
const settleStoppedGroup = async () => {
  if (!(lifecycle.stopping || ownerLost() || !isConnected())) {
    return;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isChildTreeAlive(child)) {
    await delay(10);
  }
};
killStoppedTree();
await settleStoppedGroup();
let cleanupFailed = false;
try {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch (error) {
  cleanupFailed = true;
  console.error(
    `Could not remove ${tempRoot}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
  );
}
killStoppedTree();
await new Promise((resolve) => {
  setImmediate(resolve);
});
killStoppedTree();
if (!ownerLost() && !cleanupFailed) {
  await send({ action: "cleaned" });
}
for (const signal of signals) {
  process.off(signal, onSignal);
}
if (closeError !== undefined) {
  console.error(closeError instanceof Error ? closeError.message : JSON.stringify(closeError));
  process.exit(1);
}
if (!ownerLost()) {
  const signal = received ?? child.signalCode;
  if (signal !== null) {
    process.kill(process.pid, signal);
  }
  const code = child.exitCode ?? 1;
  process.exit(code === 0 && cleanupFailed ? 1 : code);
}
process.exit(0);
