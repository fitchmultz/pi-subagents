import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import defaultFs from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { spawnActor } from "../../src/agent/actor-spawn.ts";
import { ensureActor, actor } from "../../src/agent/process.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { text } from "../support/assertions.ts";
import { dead, until } from "../support/single-agent-runtime.ts";

nodeTest(
  "spawnActor surfaces foreground publication failure without killing the spawned runner",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-publish-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(path.join(dir, "actor.lock"), { recursive: true });
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const spawned: ChildProcess[] = [];
    const realSpawn = childProcess.spawn;
    const spawnMock = t.mock.method(childProcess, "spawn", () => {
      const child = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      });
      spawned.push(child);
      return child;
    });
    const openMock = t.mock.method(fs.promises, "open", () =>
      Promise.reject(Object.assign(new Error("simulated disk full"), { code: "ENOSPC" })),
    );
    const realOpenSync = defaultFs.openSync;
    const openSyncMock = t.mock.method(
      defaultFs,
      "openSync",
      (file: defaultFs.PathLike, flags?: defaultFs.OpenMode, mode?: defaultFs.Mode | null) => {
        if (String(file).includes("exit-")) {
          throw Object.assign(new Error("simulated exit disk full"), { code: "ENOSPC" });
        }
        return realOpenSync.call(defaultFs, file, flags ?? "r", mode ?? undefined);
      },
    );
    syncBuiltinESMExports();
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    let spawnedCalled = false;
    let releasedCalled = false;
    let releaseDeadCalled = false;
    let reapedToken: string | undefined;
    try {
      await assert.rejects(
        spawnActor(base, launch, "tok-1", {
          spawned: () => {
            spawnedCalled = true;
          },
          release: () => {
            releasedCalled = true;
          },
          releaseDead: () => {
            releaseDeadCalled = true;
          },
          reaped: (token) => {
            reapedToken = token;
          },
        }),
        { code: "ENOSPC" },
      );
      assert.equal(spawnedCalled, true);
      assert.equal(releasedCalled, false);
      assert.equal(releaseDeadCalled, false);
      const child = spawned[0];
      assert.ok(child?.pid !== undefined);
      assert.equal(
        child.exitCode === null && child.signalCode === null,
        true,
        "foreground publication failure must not kill the started runner",
      );
      assert.equal(dead(child.pid), false);
      assert.equal(
        reapedToken,
        undefined,
        "a running child must not be reaped by publication failure",
      );
      process.kill(-child.pid, "SIGKILL");
      await until(() => reapedToken === "tok-1", "exit handler reaped token after runner exit");
      assert.deepEqual(uncaught, [], "ENOSPC during exit receipt write must not escape");
    } finally {
      process.off("uncaughtException", onUncaught);
      openMock.mock.restore();
      openSyncMock.mock.restore();
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      for (const child of spawned) {
        if (child.pid !== undefined && !dead(child.pid)) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  },
);

nodeTest(
  "spawnActor keeps the event loop alive until aborted spawn cleanup runs reaped and releaseDead",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-keepalive-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(path.join(dir, "actor.lock"), { recursive: true });
    const eventsFile = path.join(root, "events.jsonl");
    const actorSpawnUrl = new URL("../../src/agent/actor-spawn.ts", import.meta.url).href;
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnActor } from ${JSON.stringify(actorSpawnUrl)};
const eventsFile = ${JSON.stringify(eventsFile)};
const record = (entry) => fs.appendFileSync(eventsFile, JSON.stringify(entry) + "\\n");
const realOpenSync = fs.openSync.bind(fs);
let runnerLogFd;
fs.openSync = (...args) => {
  const fd = realOpenSync(...args);
  if (String(args[0]).endsWith("runner.log")) runnerLogFd = fd;
  return fd;
};
const originalCloseSync = fs.closeSync.bind(fs);
let failed = false;
fs.closeSync = (fd) => {
  if (!failed && fd === runnerLogFd) {
    failed = true;
    originalCloseSync(fd);
    throw Object.assign(new Error("simulated aborted spawn"), { code: "EIO" });
  }
  return originalCloseSync(fd);
};
syncBuiltinESMExports();
spawnActor(${JSON.stringify(base)}, ${JSON.stringify(launch)}, "tok-keepalive", {
  spawned: () => record("spawned"),
  release: () => record("release"),
  releaseDead: () => record("releaseDead"),
  reaped: (token) => record("reaped:" + token),
}).catch((error) => {
  record("rejected:" + (error && typeof error === "object" && "code" in error ? error.code : String(error)));
});
`;
    const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, signal) => resolve([exitCode, signal]));
    });
    assert.equal(code, 0, Buffer.concat(stderr).toString("utf8"));
    const events = fs
      .readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => String(JSON.parse(line)));
    assert.ok(events.includes("spawned"), `expected spawned in ${JSON.stringify(events)}`);
    assert.ok(
      events.includes("reaped:tok-keepalive"),
      `headless Node exited before reaped ran: ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.includes("releaseDead"),
      `headless Node exited before releaseDead ran: ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.some((entry) => entry.startsWith("rejected:")),
      `expected rejection recorded: ${JSON.stringify(events)}`,
    );
  },
);

nodeTest(
  "aborted spawn releases actor.lock including orphan publication temps so retries launch cleanly",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "aborted-spawn-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(dir, { recursive: true });
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const spawned: ChildProcess[] = [];
    const realSpawn = childProcess.spawn;
    const spawnMock = t.mock.method(
      childProcess,
      "spawn",
      (...args: Parameters<typeof childProcess.spawn>) => {
        const child = realSpawn(...args);
        spawned.push(child);
        return child;
      },
    );
    const realOpenSync = defaultFs.openSync;
    let runnerLogFd: number | undefined;
    const openSyncMock = t.mock.method(
      defaultFs,
      "openSync",
      (file: defaultFs.PathLike, flags?: defaultFs.OpenMode, mode?: defaultFs.Mode | null) => {
        const fd = realOpenSync.call(defaultFs, file, flags ?? "r", mode ?? undefined);
        if (String(file).endsWith("runner.log")) {
          runnerLogFd = fd;
        }
        return fd;
      },
    );
    const originalCloseSync = defaultFs.closeSync;
    let faultPending = true;
    const orphanTemps: string[] = [];
    const closeSyncMock = t.mock.method(defaultFs, "closeSync", (fd: number) => {
      if (faultPending && fd === runnerLogFd) {
        faultPending = false;
        // Simulate an interrupted publication temp already inside actor.lock.
        const orphan = path.join(
          dir,
          "actor.lock",
          "process.json.00000000-0000-0000-0000-000000000000.tmp",
        );
        fs.writeFileSync(orphan, "{");
        orphanTemps.push(orphan);
        originalCloseSync.call(defaultFs, fd);
        throw Object.assign(new Error("simulated interrupted publication"), { code: "EIO" });
      }
      originalCloseSync.call(defaultFs, fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(ensureActor(base, launch), { code: "EIO" });
      const first = spawned[0];
      assert.ok(first?.pid !== undefined);
      await until(() => dead(first.pid ?? 0), "aborted runner terminated");
      assert.equal(orphanTemps.length, 1, "aborted spawn must leave an orphan publication temp");
      assert.equal(fs.existsSync(orphanTemps[0] ?? ""), false);
      assert.equal(
        fs.existsSync(path.join(dir, "actor.lock")),
        false,
        "confirmed-dead abort must release actor.lock",
      );

      await ensureActor(base, launch);
      const second = spawned[1];
      assert.ok(second?.pid !== undefined);
      assert.equal(actor(base, launch)?.pid, second.pid);
    } finally {
      openSyncMock.mock.restore();
      closeSyncMock.mock.restore();
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      for (const child of spawned) {
        if (child.pid !== undefined && !dead(child.pid)) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  },
);
