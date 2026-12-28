#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  attachChildProcessLifecycle,
  trySignalChildTree,
} from "../src/shared/post-exit-stdio-guard.ts";

function isConnected() {
  return process.connected;
}

if (!isConnected()) {
  process.exit(0);
}
const args = process.argv.slice(2);
const env = { ...process.env };
delete env.PI_CODING_AGENT_DIR;
const tempRoot = mkdtempSync(
  join(process.platform === "android" ? tmpdir() : "/tmp", "pi-subagents-"),
);
env.PI_SUBAGENTS_TEST_SUITE_HOME = tempRoot;
env.PI_INTERCOM_RUNTIME_DIR = join(tempRoot, "ic");
env.HOME = tempRoot;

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
process.once("disconnect", onOwnerLoss);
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
  await once(child, "close");
  if (isConnected()) {
    try {
      process.send?.({ action: "exited" }, (error) => {
        if (error !== null) {
          onOwnerLoss();
        }
      });
    } catch {
      onOwnerLoss();
    }
  }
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
  if (
    !(lifecycle.stopping || ownerLost() || !isConnected()) ||
    process.platform === "win32" ||
    child.pid === undefined
  ) {
    return;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ESRCH"
      ) {
        return;
      }
    }
    await delay(10);
  }
};
killStoppedTree();
await settleStoppedGroup();
try {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch (error) {
  console.error(
    `Could not remove ${tempRoot}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
  );
}
killStoppedTree();
await new Promise((resolve) => {
  setImmediate(resolve);
});
killStoppedTree();
await settleStoppedGroup();
if (closeError !== undefined) {
  console.error(closeError instanceof Error ? closeError.message : JSON.stringify(closeError));
  process.exit(1);
}
if (!ownerLost()) {
  if (child.signalCode !== null) {
    process.kill(process.pid, child.signalCode);
  }
  process.exit(child.exitCode ?? 1);
}
process.exit(0);
