import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { contentText, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { conversation, ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { until } from "../support/observation-child.ts";
import {
  attachment,
  worker,
  writeLaunch,
  writeSettledResult,
} from "../support/managed-host-fixture.ts";

async function startSdkRuntime(
  t: TestContext,
  storage: "file-backed" | "in-memory",
  faux = fauxProvider(),
  observe?: ExtensionFactory,
) {
  const cwd = process.cwd();
  const agentDir = getPiAgentDir();
  const sessionManager =
    storage === "in-memory" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, agentDir);
  fs.mkdirSync(ownerDirectory(agentDir, sessionManager.getSessionId()), {
    recursive: true,
    mode: 0o700,
  });
  const runtime = await createAgentSessionRuntime(
    async (options) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: SettingsManager.inMemory({ steeringMode: "all" }),
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [
            agents,
            (pi) => {
              pi.registerProvider(faux.provider);
              return observe?.(pi);
            },
          ],
        },
      });
      return {
        ...(await createAgentSessionFromServices({ ...options, services, model: faux.getModel() })),
        services,
        diagnostics: [],
      };
    },
    {
      cwd,
      agentDir,
      sessionManager,
    },
  );
  runtime.setRebindSession((session) => session.bindExtensions({ mode: "print" }));
  await runtime.session.bindExtensions({ mode: "print" });
  t.after(() => runtime.dispose());
  return runtime;
}

function publishReport(base: string, run: Launch): void {
  fs.writeFileSync(path.join(runDirectory(base, run.id), "output.txt"), `Report: ${run.id}`);
  writeSettledResult(base, run);
}

nodeTest(
  "resuming a stopped main waits for human input, then presents the backlog in one request",
  async (t) => {
    const faux = fauxProvider();
    const activity: unknown[] = [];
    const runtime = await startSdkRuntime(t, "file-backed", faux, (pi) => {
      pi.events.on("pi-subagents:children-active", (flag) => activity.push(flag));
    });
    const { session } = runtime;
    const owner = session.sessionManager.getSessionId();
    const base = ownerDirectory(getPiAgentDir(), owner);
    const first = writeLaunch(base, owner, "first");
    const second = writeLaunch(base, owner, "second");
    const away = writeLaunch(base, owner, "third");
    spawnSdkChild(t, owner, "held");
    const received: string[][] = [];
    faux.setResponses([
      fauxAssistantMessage("Ready."),
      async (_, options) => {
        assert.ok(options?.signal !== undefined);
        publishReport(base, first);
        publishReport(base, second);
        await once(options.signal, "abort");
        return fauxAssistantMessage("Aborted.");
      },
      ({ messages }) => {
        received.push(
          messages.flatMap(
            (m) => contentText(m.content).match(/Resume after Stop|Report: \w+/g) ?? [],
          ),
        );
        return fauxAssistantMessage("Received.");
      },
    ]);
    await session.prompt("Start the main.");
    const file = session.sessionFile;
    assert.ok(file !== undefined);
    const busy = session.prompt("Work while the children finish.");
    const queued = () =>
      session.agent
        .peekQueuedMessages()
        .filter((m) => m.role === "custom" && m.customType === "agent-completion");
    await until(() => queued().length === 2, "two queued completions", 5_000);
    await Promise.all([session.abort(), busy]);
    assert.equal(queued().length, 2, "Escape leaves both notices queued");
    await runtime.newSession();
    publishReport(base, away);
    activity.length = 0;
    await runtime.switchSession(file);
    await until(() => activity.includes(true), "resumed coordinator polls child inventory", 5_000);
    await runtime.session.waitForIdle();
    assert.equal(faux.state.callCount, 2, "session navigation does not lift Stop");
    assert.equal(
      runtime.session.sessionManager
        .getEntries()
        .filter(
          (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
        ).length,
      0,
    );
    await runtime.session.prompt("Resume after Stop");
    assert.deepEqual(received, [
      ["Resume after Stop", "Report: first", "Report: second", "Report: third"],
    ]);
    assert.equal(faux.state.callCount, 3, "one request after human input");
    const receipts = runtime.session.sessionManager
      .getEntries()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.equal(receipts.length, 3);
  },
);

nodeTest("resuming an idle main wakes once for a report finished while away", async (t) => {
  const faux = fauxProvider();
  const runtime = await startSdkRuntime(t, "file-backed", faux);
  const { session } = runtime;
  const owner = session.sessionManager.getSessionId();
  const base = ownerDirectory(getPiAgentDir(), owner);
  const away = writeLaunch(base, owner, "away");
  const received: string[][] = [];
  faux.setResponses([
    fauxAssistantMessage("Ready."),
    ({ messages }) => {
      received.push(messages.flatMap((m) => contentText(m.content).match(/Report: \w+/g) ?? []));
      return fauxAssistantMessage("Received.");
    },
  ]);
  await session.prompt("Start the main.");
  const file = session.sessionFile;
  assert.ok(file !== undefined);
  await runtime.newSession();
  publishReport(base, away);
  await runtime.switchSession(file);
  await until(() => received.length > 0, "the waiting report wakes the main", 5_000);
  await runtime.session.waitForIdle();
  assert.deepEqual(received, [["Report: away"]]);
  assert.equal(faux.state.callCount, 2);
});

function spawnSdkChild(t: TestContext, owner: string, id = "sdk-detached") {
  const base = ownerDirectory(getPiAgentDir(), owner);
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  t.after(() => {
    if (sleeper.exitCode === null && sleeper.signalCode === null) {
      sleeper.kill("SIGKILL");
    }
  });
  const pid = sleeper.pid;
  assert.ok(pid !== undefined);
  const launch = writeLaunch(base, owner, id);
  write(path.join(conversation(base, launch), "actor.lock", "process.json"), {
    ...ownIdentity(pid),
    token: id,
  });
  return { sleeper, pid };
}

for (const storage of ["file-backed", "in-memory"] as const) {
  nodeTest(`disposing a ${storage} SDK runtime stops only its own detached children`, async (t) => {
    const switching = await startSdkRuntime(t, storage);
    const other = await startSdkRuntime(t, storage);
    const owner = switching.session.sessionManager.getSessionId();
    const { sleeper } = spawnSdkChild(t, owner);
    await switching.newSession();
    assert.equal(attachment(owner)?.retainsChildren, true);
    await switching.newSession();
    await other.dispose();
    assert.equal(attachment(owner)?.retainsChildren, true);
    assert.equal(sleeper.signalCode, null, "the child survives /new and unrelated disposal");
    await switching.dispose();
    assert.equal(attachment(owner)?.retainsChildren, undefined);
    await until(() => sleeper.signalCode !== null, "detached child receives a signal", 5_000);
    assert.equal(sleeper.signalCode, "SIGTERM");
  });
}

nodeTest("overlapping in-memory SDK switches do not cross-claim detached children", async (t) => {
  const first = await startSdkRuntime(t, "in-memory");
  const second = await startSdkRuntime(t, "in-memory");
  const firstOwner = first.session.sessionManager.getSessionId();
  const secondOwner = second.session.sessionManager.getSessionId();
  const { sleeper, pid } = spawnSdkChild(t, secondOwner);
  const firstAtRebind = Promise.withResolvers<undefined>();
  const bindFirst = Promise.withResolvers<undefined>();
  first.setRebindSession(async (session) => {
    firstAtRebind.resolve(undefined);
    await bindFirst.promise;
    await session.bindExtensions({ mode: "print" });
  });
  const firstSwitch = first.newSession();
  try {
    await Promise.race([firstAtRebind.promise, firstSwitch]);
    second.setRebindSession(async (session) => {
      // Both shutdowns have finished; bind the first replacement before the second.
      assert.equal(attachment(firstOwner)?.retainsChildren, true);
      assert.equal(attachment(secondOwner)?.retainsChildren, true);
      bindFirst.resolve(undefined);
      await firstSwitch;
      await session.bindExtensions({ mode: "print" });
    });
    assert.deepEqual(await second.newSession(), { cancelled: false });
  } finally {
    bindFirst.resolve(undefined);
    await firstSwitch;
  }

  await first.dispose();
  assert.equal(
    attachment(secondOwner)?.retainsChildren,
    true,
    "disposing the first runtime leaves the second runtime's detached attachment intact",
  );
  assert.equal(sleeper.signalCode, null);
  assert.doesNotThrow(() => process.kill(pid, 0));
});

for (const busy of ["locked-retained", "current-session"] as const) {
  nodeTest(
    `busy ownership for ${busy} does not skip other releases or discard the retry`,
    async (t) => {
      for (const id of ["locked-retained", "other-retained", "current-session"]) {
        fs.mkdirSync(ownerDirectory(getPiAgentDir(), id), { recursive: true, mode: 0o700 });
      }
      const first = await worker(t, "locked-retained");
      const second = await worker(t, "other-retained");
      const final = await worker(t, "current-session");
      await first.start();
      await first.switchShutdown("new", second.sessionFile);
      await second.start(first.sessionFile);
      await second.switchShutdown("new", final.sessionFile);
      await final.start(second.sessionFile);
      const lock = new OwnershipLock(ownerDirectory(getPiAgentDir(), busy));
      try {
        await assert.rejects(final.shutdown(), (error: unknown) => {
          if (busy === "locked-retained") {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 1);
            assert.match(String(error.errors[0]), /ownership is changing/);
          } else {
            assert.match(String(error), /ownership is changing/);
          }
          return true;
        });
        assert.equal(
          attachment("locked-retained")?.retainsChildren,
          busy === "locked-retained" ? true : undefined,
        );
        assert.equal(attachment("other-retained")?.retainsChildren, undefined);
        assert.equal(attachment("current-session")?.attached, busy === "current-session");
      } finally {
        lock.close();
      }
      await final.shutdown();
      assert.equal(attachment("locked-retained")?.retainsChildren, undefined);
      assert.equal(attachment("current-session")?.attached, false);
    },
  );
}

for (const reason of ["new", "resume", "fork"] as const) {
  nodeTest(
    `session_shutdown (${reason}) detaches ownership without killing running child actors, allows foreign-main resume, and stops un-adopted children on host quit`,
    async (t) => {
      const sessionId = `retain-on-${reason}`;
      const base = ownerDirectory(getPiAgentDir(), sessionId);
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      const original = await worker(t, sessionId);
      await original.start();
      fs.writeFileSync(
        original.sessionFile,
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
      const running = writeLaunch(base, sessionId, `run-${reason}`);
      write(path.join(conversation(base, running), "actor.lock", "process.json"), {
        ...ownIdentity(sleeper.pid),
        token: `tok-${reason}`,
      });

      await original.switchShutdown(reason);

      assert.equal(sleeper.exitCode, null, `child actor must survive /${reason}`);
      assert.equal(sleeper.signalCode, null, `child actor must not be signaled on /${reason}`);
      const detached = attachment(sessionId);
      assert.equal(detached?.attached, false, "switched-away session is no longer live-attached");

      // Another process (such as a second terminal running /resume) can attach without conflict.
      const foreignOwner = { pid: process.ppid };
      const adopter = await worker(t, sessionId, {
        owner: foreignOwner,
        ready: Promise.resolve(true),
      });
      await adopter.start();
      await until(
        () => attachment(sessionId)?.pid === foreignOwner.pid,
        "foreign main adopts",
        5_000,
      );
      assert.equal(attachment(sessionId)?.attached, true);
      await adopter.switchShutdown("new");

      // Re-attach as the local process, switch to a new session, then quit: un-adopted retained children stop cleanly.
      const localResumed = await worker(t, sessionId);
      await localResumed.start();
      const nextSession = await worker(t, `${sessionId}-next`);
      await localResumed.switchShutdown(reason, nextSession.sessionFile);
      assert.equal(sleeper.exitCode, null);

      // An unready foreign worker quitting never owned this retained generation.
      const unready = await worker(t, sessionId, {
        owner: foreignOwner,
        ready: Promise.resolve(false),
      });
      await unready.start();
      await unready.shutdown("release");

      await nextSession.start(localResumed.sessionFile, reason);
      await nextSession.shutdown();

      await until(
        () => sleeper.exitCode !== null || sleeper.signalCode !== null,
        "retained child actor stops when the host finally quits",
        5_000,
      );
      assert.equal(attachment(sessionId)?.attached, false);
    },
  );
}
