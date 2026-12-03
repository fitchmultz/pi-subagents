import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { Parking } from "../../src/agent/parking.ts";
import { ownerDirectory } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";

nodeTest("opening a saved child journal keeps its run directory for sessions", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "child-parking-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const cwd = path.join(agentDir, "worktree");
  const base = ownerDirectory(agentDir, "parent");
  const runDir = path.join(base, "run");
  fs.mkdirSync(cwd);
  fs.mkdirSync(runDir, { recursive: true });
  const sdk = await loadSDK(packageRoot());
  const manager = sdk.SessionManager.create(cwd, runDir);
  manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  });
  const file = manager.getSessionFile();
  assert.ok(file !== undefined, "expected a persisted child journal");
  const launch = { ...usageLaunch(file), agentDir, cwd, sessionId: manager.getSessionId() };
  const reopened = new Parking(base, launch, "generation", sdk).open();

  assert.equal(reopened.getSessionFile(), file);
  assert.equal(reopened.getSessionDir(), runDir);
});
