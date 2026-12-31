import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { commandSchema } from "../../src/agent/contracts.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { conversation, ownerDirectory, read, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { text } from "../support/assertions.ts";
import { until } from "../support/observation-child.ts";
import {
  attachment,
  worker,
  writeLaunch,
  writeSettledResult,
} from "../support/managed-host-fixture.ts";

nodeTest(
  "background_work reports running and undelivered subagent runs with host-accurate survivesRestart and stop cancellation",
  async (t) => {
    const sessionId = "bg-work-unmanaged";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const host = await worker(t, sessionId);
    fs.mkdirSync(path.dirname(host.sessionFile), { recursive: true });
    fs.writeFileSync(
      host.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    await host.start();

    // Live child actor (disposable subprocess so stop verification stays real).
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    t.after(() => {
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        sleeper.kill("SIGKILL");
      }
    });
    assert.ok(sleeper.pid !== undefined);
    const running = writeLaunch(base, sessionId, "run-live", "worker-a");
    const actorDir = path.join(conversation(base, running), "actor.lock");
    write(path.join(actorDir, "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-live",
    });

    // Interrupted run (no actor claim, no result): must never stall hosts.
    writeLaunch(base, sessionId, "run-dead", "dead-worker");

    // Settled run without a recorded completion receipt: must remain listed until published.
    const settled = writeLaunch(base, sessionId, "run-settled", "worker-b");
    writeSettledResult(base, settled);

    const beforeReceipt = await host.backgroundWork();
    assert.deepEqual(
      beforeReceipt.map(({ id, description, survivesRestart }) => ({
        id,
        description,
        survivesRestart,
      })),
      [
        { id: "run-live", description: "Subagent worker-a (run-live)", survivesRestart: false },
        {
          id: "run-settled",
          description: "Subagent worker-b (run-settled)",
          survivesRestart: false,
        },
      ],
    );

    // Recording the completion receipt removes the settled run while keeping the live run.
    fs.appendFileSync(
      host.sessionFile,
      `${JSON.stringify({
        type: "custom_message",
        id: "entry-settled-1",
        customType: "agent-completion",
        details: { owner: sessionId, id: "run-settled", completed: true },
      })}\n`,
    );
    const afterReceipt = await host.backgroundWork();
    assert.deepEqual(
      afterReceipt.map(({ id, survivesRestart }) => ({ id, survivesRestart })),
      [{ id: "run-live", survivesRestart: false }],
    );

    // Cancelling the live item enqueues a real stop command and stops the disposable actor.
    const liveItem = afterReceipt[0];
    assert.ok(liveItem !== undefined);
    write(path.join(conversation(base, running), "admissions", `${running.id}.json`), {
      id: running.id,
      runId: running.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    await liveItem.cancel();
    const commandFiles = fs.readdirSync(path.join(conversation(base, running), "commands"));
    assert.equal(commandFiles.length, 1);
    await until(
      () => sleeper.exitCode !== null || sleeper.signalCode !== null,
      "disposable actor exits after cancel",
      5_000,
    );
    assert.deepEqual(
      (await host.backgroundWork()).map((item) => item.id),
      [running.id],
      "the interruption remains pending until its own native receipt",
    );
    const { notices } = notifications(
      { sessionManager: SessionManager.open(host.sessionFile) },
      base,
      sessionId,
    );
    assert.equal(notices.length, 1);
    assert.match(
      text(notices[0]?.message.content),
      /^Child run run-live: interrupted\..*agent_runs inspect id=run-live/u,
    );
    fs.appendFileSync(
      host.sessionFile,
      `${JSON.stringify({
        type: "custom_message",
        id: "entry-interrupted",
        customType: "agent-completion",
        details: { owner: sessionId, id: running.id, completed: true, status: "interrupted" },
      })}\n`,
    );
    assert.deepEqual(await host.backgroundWork(), []);
    await host.shutdown();
  },
);

nodeTest(
  "background_work lets a restarting launcher cancel before readiness, but refuses a foreign live launcher",
  async (t) => {
    const sessionId = "bg-work-managed";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const ready = Promise.withResolvers<boolean>();
    const owner = { pid: process.ppid };
    const first = await worker(t, sessionId, { owner, ready: Promise.resolve(true) });
    fs.mkdirSync(path.dirname(first.sessionFile), { recursive: true });
    fs.writeFileSync(
      first.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    t.after(() => {
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        sleeper.kill("SIGKILL");
      }
    });
    assert.ok(sleeper.pid !== undefined);
    const running = writeLaunch(base, sessionId, "run-managed");
    write(path.join(conversation(base, running), "actor.lock", "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-managed",
    });

    await first.start();
    await until(() => attachment(sessionId)?.attached === true, "first main attachment", 5_000);
    const original = attachment(sessionId);
    assert.equal(original?.pid, owner.pid);
    const foreign = await worker(t, sessionId, {
      owner: { pid: process.pid },
      ready: Promise.withResolvers<boolean>().promise,
    });
    await foreign.start();
    const [foreignItem] = await foreign.backgroundWork();
    assert.ok(foreignItem !== undefined);
    await assert.rejects(foreignItem.cancel(), /Another live main is attached to this session/);
    const commands = path.join(conversation(base, running), "commands");
    assert.equal(fs.existsSync(commands), false, "foreign worker must not queue a stop");
    assert.deepEqual(
      (await first.backgroundWork()).map(({ id }) => id),
      [running.id],
    );
    assert.deepEqual(attachment(sessionId), original);
    await foreign.shutdown("handoff");
    await first.shutdown("handoff");

    const managed = await worker(t, sessionId, { owner, ready: ready.promise });
    await managed.start(first.sessionFile, "resume");
    assert.deepEqual(attachment(sessionId), original, "replacement has not yet attached");
    const inherited = await managed.backgroundWork();
    assert.deepEqual(
      inherited.map(({ id, description, survivesRestart }) => ({
        id,
        description,
        survivesRestart,
      })),
      [{ id: "run-managed", description: "Subagent run-managed", survivesRestart: true }],
    );

    const [inheritedItem] = inherited;
    assert.ok(inheritedItem !== undefined);
    await inheritedItem.cancel();
    const [stopFile, ...otherCommands] = fs.readdirSync(commands);
    assert.ok(stopFile !== undefined);
    assert.deepEqual(otherCommands, []);
    const command = read(path.join(commands, stopFile), commandSchema);
    assert.equal(command?.action, "stop");
    assert.equal(command.actorToken, "tok-managed");
    await until(
      () => sleeper.exitCode !== null || sleeper.signalCode !== null,
      "inherited actor exits before readiness",
      5_000,
    );

    ready.resolve(true);
    await until(
      () => attachment(sessionId)?.generation !== original.generation,
      "replacement attachment",
      5_000,
    );
    assert.equal(attachment(sessionId)?.attached, true);
    assert.deepEqual(await managed.backgroundWork(), []);

    await managed.shutdown("handoff");
  },
);

nodeTest(
  "background_work cancel() returns a rejected promise rather than throwing synchronously when stop refuses an unverified shell",
  async (t) => {
    const sessionId = "bg-work-unverified-cancel";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const host = await worker(t, sessionId);
    fs.writeFileSync(
      host.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    await host.start();

    const unverified = writeLaunch(base, sessionId, "run-unverified");
    const directory = conversation(base, unverified);
    const claim = {
      pid: process.pid,
      identity: "unverified",
      token: "tok-unverified",
    };
    write(path.join(directory, "actor.lock", "process.json"), claim);
    write(path.join(directory, "shells", claim.token, "shell.json"), claim);

    const items = await host.backgroundWork();
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item !== undefined);
    // Must not throw synchronously out of a caller's .map(item => item.cancel()).
    let returned: Promise<void> | undefined;
    assert.doesNotThrow(() => {
      returned = item.cancel();
    });
    assert.ok(returned instanceof Promise);
    await assert.rejects(returned, /Cannot verify actor process identity/);
    await host.shutdown();
  },
);
