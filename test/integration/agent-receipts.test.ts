import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest, type TestContext } from "node:test";
import {
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { match, spy, stub } from "sinon";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import agents from "../../src/agent/index.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  completionDelivery,
  deliver,
  notifications,
  published,
  settle,
} from "../../src/agent/notifications.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { AgyAgentOwner } from "../../src/pi-intercom/agy/agent-runs.ts";
import { agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { waitFor } from "../support/native-readiness.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";

async function fixture(t: TestContext, content = "Publish native fixture history") {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pi-agent-receipts-"));
  const manager = SessionManager.create(root, path.join(root, "sessions"));
  manager.appendMessage({ role: "user", content, timestamp: 1 });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Fixture history" }],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    timestamp: 2,
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const native = await createNativeSessionFixture({
    cwd: root,
    agentDir: root,
    sessionManager: manager,
  });
  t.after(async () => {
    await native.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = manager.getSessionFile();
  assert.notEqual(file, undefined);
  if (file === undefined) {
    throw new Error("Native fixture did not create a session file");
  }
  const launch = { ...usageLaunch(file), owner: manager.getSessionId() };
  return { ...native, manager, file, launch };
}

nodeTest(
  "a restarted parent detects remote PID reuse without an exit receipt or synchronous ps",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const h = await fixture(t);
    const { launch } = h;
    const base = path.join(launch.cwd, "runs");
    const dir = path.join(base, launch.id);
    const file = path.join(dir, "actor.lock/process.json");
    const child = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    t.after(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    await once(child, "spawn");
    assert.ok(child.pid !== undefined);
    const current = ownIdentity(child.pid);
    assert.notEqual(current.identity, "unverified");
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "admissions", `${launch.id}.json`), {
      id: launch.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    write(file, { ...current, token: "live" });
    const blocking = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const binding = {
      base,
      owner: launch.owner,
      agentDir: launch.agentDir,
      context: h.context,
      host: undefined,
    };
    const attach = () => {
      const coordinator = new CompletionCoordinator(
        h.pi,
        new BackgroundReporter(() => h.context),
        () => assert.fail("headless"),
      );
      coordinator.start(binding);
      coordinator.scan();
      return coordinator;
    };
    const first = attach();
    first.close();
    assert.equal(published(h.context, launch), undefined);
    // A claim predating the current group leader is evidence of a reused, still-live PID.
    const identity =
      process.platform === "linux"
        ? current.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) - 1n))
        : current.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    assert.notEqual(identity, current.identity);
    write(file, { ...current, identity, token: "lost" });
    fs.utimesSync(file, 1, 1);
    const other = { ...launch, id: "replacement", rootId: "replacement" };
    const otherDir = path.join(base, other.id);
    const replacing = path.join(otherDir, "actor.lock/process.json");
    write(path.join(otherDir, "launch.json"), other);
    write(path.join(otherDir, "admissions", `${other.id}.json`), {
      id: other.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    write(replacing, { ...current, identity, token: "retired" });
    fs.utimesSync(replacing, 1, 1);
    const resumed = attach();
    try {
      // The scan captured both obsolete claims. Replace one before asynchronous
      // verdicts return: the same live PID now belongs to a different generation.
      write(replacing, { ...current, token: "replacement" });
      assert.equal(
        published(h.context, launch),
        undefined,
        "PID reuse requires asynchronous proof",
      );
      await waitFor(
        () => published(h.context, launch) !== undefined,
        "the native interruption receipt",
      );
      await h.session.waitForIdle();
      resumed.scan();
    } finally {
      resumed.close();
    }
    assert.equal(
      published(h.context, other),
      undefined,
      "a late verdict cannot close the replacement",
    );
    const notices = h.manager
      .getEntries()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.equal(notices.length, 1);
    const notice = notices[0];
    assert.ok(notice?.type === "custom_message" && typeof notice.content === "string");
    assert.match(notice.content, /: interrupted\./);
    assert.equal(fs.existsSync(path.join(dir, "result.json")), false);
    assert.equal(
      blocking.mock.calls.filter(({ arguments: [cmd] }) => path.basename(cmd) === "ps").length,
      0,
    );
  },
);

function agyOwner(owner: string, cwd: string, delivered: string[]) {
  return new AgyAgentOwner({
    owner,
    cwd: () => cwd,
    deliverNotice: (notice, callbacks) => {
      delivered.push(notice.id);
      callbacks.commit();
      return Promise.resolve();
    },
  });
}

for (const kind of ["native", "agy"]) {
  nodeTest(`${kind} retries transient accounting writes without a file edit`, async (t) => {
    const h = await fixture(t);
    const child = await fixture(t);
    const owner = kind === "agy" ? agyPeerId(h.launch.owner) : h.launch.owner;
    const base = ownerDirectory(getPiAgentDir(), owner);
    const delivered: string[] = [];
    const coordinator =
      kind === "agy"
        ? agyOwner(owner, h.launch.cwd, delivered)
        : new CompletionCoordinator(h.pi, new BackgroundReporter(() => h.context), () => {
            throw new Error("Headless fixture should not load the observer");
          });
    t.after(async () => {
      await coordinator.close();
      fs.rmSync(base, { recursive: true, force: true });
    });
    fs.mkdirSync(base, { recursive: true });
    const ledger = path.join(base, "agy-receipts.json");
    if (coordinator instanceof AgyAgentOwner) {
      write(ledger, { version: 1, completions: ["old"], escalations: [], notes: [] });
      await coordinator.runs({ action: "list" });
    } else {
      coordinator.start({
        base,
        owner,
        agentDir: getPiAgentDir(),
        context: h.context,
        host: undefined,
      });
    }
    const baseline = child.manager.getEntries().map((entry) => entry.id);
    const terminalCandidate = child.manager.appendCustomEntry("fixture", {});
    for (const id of ["bad", "healthy", "pending"]) {
      write(path.join(base, id, "launch.json"), {
        ...h.launch,
        id,
        rootId: id,
        owner,
        sessionFile: child.file,
        sessionId: child.manager.getSessionId(),
      });
    }
    fs.writeFileSync(path.join(base, "bad", "result.json"), "{");
    const result = { owner, status: "completed", endedAt: 2 };
    write(path.join(base, "healthy", "result.json"), { ...result, id: "healthy" });
    const pending = path.join(base, "pending", "result.json");
    write(pending, {
      ...result,
      id: "pending",
      accountingPending: { baseline, terminalCandidate },
    });
    const rename = stub(fs, "renameSync").callThrough();
    const repair = rename.withArgs(match.any, pending);
    const full = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    repair.onFirstCall().throws(full);
    repair.onSecondCall().throws(full);
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      coordinator.scan();
      assert.equal(repair.callCount, 1);
      t.mock.timers.tick(200);
      assert.equal(repair.callCount, 2, "retry without a filesystem hint");
      t.mock.timers.tick(200);
      assert.equal(repair.callCount, 2, "repeated write failures back off");
      t.mock.timers.tick(200);
      assert.equal(
        record(JSON.parse(fs.readFileSync(pending, "utf8"))).terminalEntryId,
        terminalCandidate,
      );
    } finally {
      t.mock.timers.reset();
      rename.restore();
      syncBuiltinESMExports();
    }
    if (coordinator instanceof AgyAgentOwner) {
      assert.deepEqual(record(JSON.parse(fs.readFileSync(ledger, "utf8"))).completions, [
        "old",
        "healthy",
        "pending",
      ]);
    } else {
      await h.session.waitForIdle();
      for (const entry of h.manager.getEntries()) {
        if (entry.type === "custom_message" && entry.customType === "agent-completion") {
          delivered.push(String(record(entry.details).id));
        }
      }
    }
    assert.deepEqual(delivered, ["healthy", "pending"]);
  });
}

nodeTest("agy retains only previously awaited accounting retries", async (t) => {
  const child = await fixture(t);
  const owner = agyPeerId(child.launch.owner);
  const delivered: string[] = [];
  const agy = agyOwner(owner, child.launch.cwd, delivered);
  const rename = stub(fs, "renameSync").callThrough();
  syncBuiltinESMExports();
  t.after(async () => {
    rename.restore();
    syncBuiltinESMExports();
    await agy.close();
    fs.rmSync(agy.base, { recursive: true, force: true });
  });
  const baseline = child.manager.getEntries().map((entry) => entry.id);
  const terminalCandidate = child.manager.appendCustomEntry("fixture", {});
  const launch = (id: string) => {
    const dir = path.join(agy.base, id);
    write(path.join(dir, "launch.json"), {
      ...child.launch,
      id,
      rootId: id,
      owner,
      sessionId: child.manager.getSessionId(),
    });
    return path.join(dir, "result.json");
  };
  const result = (id: string) => ({ owner, id, status: "completed", endedAt: 2 });
  const failRepair = (id: string) => {
    const file = path.join(agy.base, id, "result.json");
    write(file, { ...result(id), accountingPending: { baseline, terminalCandidate } });
    const repair = rename.withArgs(match.any, file);
    repair.resetHistory();
    return repair.throws(Object.assign(new Error("Disk full"), { code: "ENOSPC" }));
  };

  launch("tracked");
  await agy.runs({ action: "list" });
  agy.scan();
  assert.ok(agy.hasActiveWork(), "initially waiting for a result");
  const repair = failRepair("tracked");
  agy.scan();
  assert.ok(repair.called);
  assert.ok(agy.hasActiveWork(), "switching conversations must not cancel the retry");
  agy.scan();
  assert.ok(agy.hasActiveWork(), "the same run stays active across repeated failures");
  repair.callThrough();
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked"]);
  assert.equal(agy.hasActiveWork(), false, "healthy delivery releases the peer");

  const bad = launch("bad");
  agy.scan();
  fs.writeFileSync(bad, "{");
  agy.scan();
  assert.equal(agy.hasActiveWork(), false, "permanent corruption ends a prior wait");
  fs.rmSync(path.dirname(bad), { recursive: true });

  // Withhold the terminal entry's publishing LF until the original notice has settled.
  fs.truncateSync(child.file, fs.statSync(child.file).size - 1);
  const accounting = launch("accounting");
  const rewrite = failRepair("accounting");
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting"]);
  assert.ok(rewrite.notCalled);
  assert.ok(agy.hasActiveWork(), "pending accounting awaits the child journal");
  fs.appendFileSync(child.file, "\n");
  agy.scan();
  assert.ok(rewrite.calledOnce);
  assert.ok(agy.hasActiveWork(), "the same run still owns the accounting retry");
  // The new run shares the journal but must not inherit the previous run's wait.
  launch("fresh");
  const fresh = failRepair("fresh");
  rewrite.callThrough();
  agy.scan();
  assert.ok(fresh.calledOnce);
  assert.equal(
    record(JSON.parse(fs.readFileSync(accounting, "utf8"))).terminalEntryId,
    terminalCandidate,
  );
  assert.equal(
    agy.hasActiveWork(),
    false,
    "repaired accounting releases the peer without redelivery",
  );
  assert.deepEqual(delivered, ["tracked", "accounting"]);

  agy.scan();
  assert.ok(fresh.calledTwice);
  assert.equal(agy.hasActiveWork(), false, "newly discovered retries remain repair-only");

  launch("pending");
  launch("bad");
  agy.scan();
  fs.writeFileSync(bad, "{");
  const retry = failRepair("pending");
  write(launch("healthy"), result("healthy"));
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting", "healthy"]);
  assert.ok(agy.hasActiveWork(), "only the awaited retry still needs the peer");
  retry.callThrough();
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting", "healthy", "pending"]);
  assert.equal(agy.hasActiveWork(), false, "neither unrelated failure keeps the peer alive");
});

nodeTest(
  "partial scans return healthy notices and repair paths without an inventory",
  async (t) => {
    const h = await fixture(t);
    const { owner } = h.launch;
    const base = path.join(h.launch.cwd, "runs");
    for (const id of ["bad", "healthy", "unfinished"]) {
      write(path.join(base, id, "launch.json"), { ...h.launch, id, rootId: id });
    }
    const broken = path.join(base, "bad", "result.json");
    fs.writeFileSync(broken, "{");
    write(path.join(base, "healthy", "result.json"), {
      id: "healthy",
      owner,
      status: "completed",
      endedAt: 2,
    });
    const { notices, awaitedRunIds, watchPaths, outcome } = notifications(h.context, base, owner);
    assert.deepEqual(
      notices.map((notice) => notice.id),
      ["healthy"],
    );
    assert.equal(outcome.kind, "partial");
    assert.ok(outcome.error instanceof SyntaxError);
    assert.equal(outcome.retryRunIds.size, 0);
    assert.ok(watchPaths.has(broken));
    assert.ok(watchPaths.has(path.join(base, "bad", "launch.json")));
    const active = path.join(base, "unfinished", "result.json");
    assert.ok(watchPaths.has(active));
    assert.deepEqual([...awaitedRunIds], ["unfinished"]);

    // The JSON projection wraps read faults in SyntaxError too.
    const read = stub(fs, "readSync").callThrough();
    read.onFirstCall().throws(Object.assign(new Error("read failed"), { code: "EIO" }));
    syncBuiltinESMExports();
    try {
      const { outcome: failed } = notifications(h.context, base, owner);
      assert.equal(failed.kind, "partial");
      assert.ok(failed.error instanceof SyntaxError);
      assert.equal(failed.retryRunIds.size, 1);
    } finally {
      read.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "a non-blocking Overseer note wakes an idle parent once as a steer and completions still deliver",
  async (t) => {
    const h = await fixture(t);
    const base = path.join(h.launch.cwd, "runs");
    const launch = { ...h.launch, overseer: { enabled: true as const, judge: "auto" as const } };
    write(path.join(base, launch.id, "launch.json"), launch);
    write(path.join(base, launch.id, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-1",
          runId: launch.id,
          owner: launch.owner,
          at: Date.now(),
          model: "cloudflare-ai-gateway/claude-haiku-5-5",
          findings: [
            {
              kind: "invented_constraint",
              file: "src/update.ts",
              excerpt: "const extraCap = 10;",
              why: "Minor heads-up.",
              blocking: false,
            },
          ],
        },
      ],
    });
    const first = notifications(h.context, base, launch.owner);
    assert.equal(first.notices.length, 1);
    assert.equal(first.notices[0]?.message.customType, "overseer-note");
    h.faux.setResponses([
      fauxAssistantMessage("Reviewed the note."),
      fauxAssistantMessage("Reviewed the completion."),
    ]);
    const send = t.mock.method(h.pi, "sendMessage");
    assert.equal(h.context.isIdle(), true);
    deliver(h.pi, h.context, first.notices);
    assert.deepEqual(send.mock.calls[0]?.arguments[1], {
      triggerTurn: true,
      deliverAs: "steer",
    });
    await h.session.waitForIdle();
    assert.equal(h.faux.state.callCount, 1);
    assert.equal(
      h.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "overseer-note")
        .length,
      1,
      "the wake publishes exactly one durable note receipt",
    );
    // Releasing admissions at turn end must not duplicate the note on the next scan.
    settle(launch.owner, false);
    const second = notifications(h.context, base, launch.owner);
    assert.equal(second.notices.length, 0);

    write(path.join(base, launch.id, "result.json"), {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: Date.now(),
      changedFiles: ["src/update.ts"],
    });
    const comp = notifications(h.context, base, launch.owner);
    assert.equal(comp.notices.length, 1);
    deliver(h.pi, h.context, comp.notices);
    await h.session.waitForIdle();
    assert.equal(h.faux.state.callCount, 2);
    const receipt = published(h.context, launch);
    assert.ok(receipt !== undefined, "the SDK published the queued completion");
    const notice = h.manager.getEntries().find((entry) => entry.id === receipt);
    assert.ok(notice?.type === "custom_message" && typeof notice.content === "string");
    assert.doesNotMatch(notice.content, /Overseer review required|approved.*changes_requested/u);
  },
);

nodeTest(
  "a queued overseer-note stays deduplicated across async turn_end while a dropped completion recovers",
  async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "pi-agent-note-race-"));
    const agentDir = getPiAgentDir();
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const noteRunId = "overseen-child-race";
    const doneRunId = "completed-child-dropped";
    write(path.join(base, noteRunId, "launch.json"), {
      ...usageLaunch(path.join(root, "unused-note-child.jsonl")),
      id: noteRunId,
      rootId: noteRunId,
      owner,
      overseer: { enabled: true as const, judge: "auto" as const },
    });
    write(path.join(base, doneRunId, "launch.json"), {
      ...usageLaunch(path.join(root, "unused-done-child.jsonl")),
      id: doneRunId,
      rootId: doneRunId,
      owner,
    });

    const streamStarted = Promise.withResolvers<undefined>();
    const releaseStream = Promise.withResolvers<undefined>();
    let asyncTurnEndRan = false;
    const faux = createFauxCore({
      api: "anthropic-messages",
      provider: "note-race-provider",
      models: [{ id: "race-model" }],
    });
    const [model] = faux.models;
    faux.setResponses([
      async () => {
        streamStarted.resolve(undefined);
        await releaseStream.promise;
        return fauxAssistantMessage("Parent turn complete.");
      },
      fauxAssistantMessage("Handled the note."),
      fauxAssistantMessage("Handled the recovered completion."),
    ]);

    const services = await createAgentSessionServices({
      cwd: root,
      agentDir,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          (pi) => {
            pi.registerProvider(
              createProvider({
                id: faux.provider,
                auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
                models: faux.models,
                api: { stream: faux.stream, streamSimple: faux.streamSimple },
              }),
            );
          },
          agents,
          (pi) => {
            // Later extension (like pi-posthorse) awaiting async I/O in turn_end while queued messages wait.
            pi.on("turn_end", async () => {
              await delay(40);
              asyncTurnEndRan = true;
            });
          },
        ],
      },
    });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      model,
      noTools: "builtin",
    });
    t.after(async () => {
      releaseStream.resolve(undefined);
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await session.abort();
      session.dispose();
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });

    await session.bindExtensions({ mode: "print" });
    const promptPromise = session.prompt("Run streaming parent turn", {
      expandPromptTemplates: false,
    });
    await streamStarted.promise;
    assert.equal(session.isIdle, false, "parent must be mid-stream when notices arrive");

    write(path.join(base, doneRunId, "result.json"), {
      id: doneRunId,
      owner,
      status: "completed",
      endedAt: Date.now(),
    });
    fs.writeFileSync(path.join(base, doneRunId, "output.txt"), "Completed output");
    await waitFor(
      () =>
        completionDelivery(owner, doneRunId, undefined).kind === "held" &&
        session.agent
          .peekQueuedMessages()
          .some(
            (message) =>
              message.role === "custom" &&
              message.customType === "agent-completion" &&
              record(message.details).id === doneRunId,
          ),
      "the child completion queued during the parent turn",
    );
    // Drop only the completion. The note below must stay steered across turn_end.
    session.clearQueue();
    const steer = t.mock.method(session.agent, "steer");
    const followUp = t.mock.method(session.agent, "followUp");
    write(path.join(base, noteRunId, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-race-1",
          runId: noteRunId,
          owner,
          at: Date.now(),
          model: "cloudflare-ai-gateway/claude-haiku-5-5",
          findings: [
            {
              kind: "invented_constraint",
              file: "src/race.ts",
              excerpt: "const x = 1;",
              why: "Steered while parent is streaming.",
              blocking: false,
            },
          ],
        },
      ],
    });
    await waitFor(
      () =>
        completionDelivery(owner, "note:note-race-1", undefined).kind === "held" &&
        session.agent
          .peekQueuedMessages()
          .some(
            (message) =>
              message.role === "custom" &&
              message.customType === "overseer-note" &&
              record(message.details).noteId === "note-race-1",
          ),
      "the note queued during the parent turn",
    );
    assert.equal(completionDelivery(owner, doneRunId, undefined).kind, "held");
    const queued = steer.mock.calls[0]?.arguments[0];
    assert.ok(queued?.role === "custom" && queued.customType === "overseer-note");
    assert.equal(followUp.mock.callCount(), 0, "overseer-note must never use followUp");

    releaseStream.resolve(undefined);
    await promptPromise;
    await session.waitForIdle();
    assert.equal(asyncTurnEndRan, true);

    const noteEntries = manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "overseer-note");
    assert.equal(noteEntries.length, 1, "overseer-note must be journaled exactly once");

    const completionEntries = manager
      .getEntries()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "agent-completion" &&
          record(entry.details).id === doneRunId,
      );
    assert.equal(
      completionEntries.length,
      1,
      "the dropped completion must recover after the queued note drains",
    );
  },
);

nodeTest(
  "physical parent receipt authority follows LF, prefix replacement, inode, shrink and recovery, not stale memory",
  async (t) => {
    const h = await fixture(t);
    const before = fs.readFileSync(h.file, "utf8");
    const receiptId = h.manager.appendCustomMessageEntry(
      "agent-completion",
      "Literal result",
      false,
      {
        owner: h.launch.owner,
        id: "run",
        completed: true,
      },
    );
    const complete = fs.readFileSync(h.file, "utf8");
    const entryCount = h.manager.getEntries().length;
    assert.equal(published(h.context, h.launch), receiptId);
    const reads = spy(fs, "readSync");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 10; i++) {
        assert.equal(published(h.context, h.launch), receiptId);
      }
      assert.equal(reads.callCount, 0, "unchanged journals are not reread by completion polling");
    } finally {
      reads.restore();
      syncBuiltinESMExports();
    }
    const stat = fs.statSync(h.file);
    const wrong = complete.replace(
      `"owner":"${h.launch.owner}"`,
      `"owner":"${"x".repeat(h.launch.owner.length)}"`,
    );
    assert.notEqual(wrong, complete);
    assert.equal(Buffer.byteLength(wrong), Buffer.byteLength(complete));
    fs.writeFileSync(h.file, wrong);
    fs.utimesSync(h.file, stat.atime, stat.mtime);
    assert.equal(
      published(h.context, h.launch),
      undefined,
      "same-size/stamp edit invalidates physical authority",
    );
    fs.writeFileSync(h.file, complete);
    assert.equal(published(h.context, h.launch), receiptId, "restore the valid cached prefix");
    // Same-inode growth follows the native append-only contract. An outside prefix
    // edit followed by an append between observations is outside that contract.
    SessionManager.open(h.file).appendMessage({
      role: "user",
      content: "native append",
      timestamp: 3,
    });
    assert.equal(published(h.context, h.launch), receiptId);
    fs.writeFileSync(h.file + ".replacement", complete);
    fs.renameSync(h.file + ".replacement", h.file);
    assert.equal(published(h.context, h.launch), receiptId, "replacement inode is inspected");
    fs.writeFileSync(h.file, before);
    assert.equal(published(h.context, h.launch), undefined, "truncation removes a former receipt");
    fs.appendFileSync(h.file, complete.slice(before.length).trimEnd());
    assert.equal(published(h.context, h.launch), undefined, "valid JSON without LF is unpublished");
    fs.appendFileSync(h.file, "\n");
    assert.equal(published(h.context, h.launch), receiptId);
    fs.appendFileSync(h.file, "not JSON\n");
    assert.throws(() => published(h.context, h.launch), SyntaxError);
    fs.writeFileSync(h.file, complete);
    assert.equal(
      published(h.context, h.launch),
      receiptId,
      "a failed scan does not poison recovery",
    );
    assert.equal(
      h.manager.getEntries().length,
      entryCount,
      "all external transitions occurred with stale native memory",
    );
  },
);

nodeTest(
  "native migration and a later append invalidate warmed physical receipt IDs",
  async (t) => {
    const h = await fixture(t);
    const before = h.manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: h.launch.owner,
      id: h.launch.id,
      completed: true,
    });
    const legacy = fs
      .readFileSync(h.file, "utf8")
      .replace('"version":3', '"version":1')
      .replace(`"id":"${before}"`, '"id":"legacy-receipt"');
    fs.writeFileSync(h.file, legacy);
    assert.equal(published(h.context, h.launch), "legacy-receipt", "warm the valid legacy prefix");
    const warmed = fs.statSync(h.file, { bigint: true });
    const migrated = SessionManager.open(h.file);
    const receipt = migrated
      .getEntries()
      .find((entry) => entry.type === "custom_message" && entry.customType === "agent-completion");
    assert.ok(receipt);
    assert.notEqual(receipt.id, "legacy-receipt", "native v1 migration assigns new entry IDs");
    migrated.appendMessage({ role: "user", content: "after migration", timestamp: 3 });
    const after = fs.statSync(h.file, { bigint: true });
    assert.ok(after.size > warmed.size, "the native rewrite plus append grew the warmed journal");
    t.diagnostic(`native migration replaced inode: ${after.ino !== warmed.ino}`);
    assert.ok(
      fs
        .readFileSync(h.file, "utf8")
        .split("\n")
        .slice(0, -1)
        .some((line) => record(JSON.parse(line)).id === receipt.id),
      "the migrated ID is physically LF-published",
    );
    assert.equal(published(h.context, h.launch), receipt.id, "native memory is still stale");
    assert.ok(h.manager.getEntry(before), "the former receipt remains in the old manager");
  },
);

nodeTest(
  "native receipt reconciliation reads only the published suffix after ordinary appends",
  async (t) => {
    const h = await fixture(t, "x".repeat(1024 * 1024));
    const receipt = h.manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: h.launch.owner,
      id: h.launch.id,
      completed: true,
    });
    assert.equal(published(h.context, h.launch), receipt);
    for (let i = 0; i < 3; i++) {
      const before = fs.statSync(h.file).size;
      const launch = { ...h.launch, id: `run-${i}` };
      const appended = h.manager.appendCustomMessageEntry("agent-completion", "later", false, {
        owner: launch.owner,
        id: launch.id,
        completed: true,
      });
      const suffix = fs.statSync(h.file).size - before;
      const reads = spy(fs, "readSync");
      syncBuiltinESMExports();
      try {
        assert.equal(published(h.context, launch), appended, "the new physical receipt is indexed");
        assert.equal(published(h.context, h.launch), receipt);
        const bytes = reads.getCalls().reduce((total, call) => total + call.returnValue, 0);
        t.diagnostic(`native receipt append: ${suffix} bytes; readSync: ${bytes} bytes`);
        assert.ok(bytes <= suffix + 4096, `native append of ${suffix} bytes reread ${bytes} bytes`);
      } finally {
        reads.restore();
        syncBuiltinESMExports();
      }
    }
  },
);

nodeTest(
  "native recovery publishes a completion backlog chronologically once, then polls history without rereads",
  async (t) => {
    const h = await fixture(t);
    const base = path.join(path.dirname(h.file), "runs");
    const childOwner = await fixture(t);
    const child = childOwner.file;
    childOwner.manager.appendCustomEntry("pending-padding", "x".repeat(1_048_576));
    const baseline = childOwner.manager.getEntries().map((entry) => entry.id);
    const terminal = childOwner.manager.appendCustomEntry("fixture", {});
    // Fault-inject only the publication boundary of an otherwise native-written journal.
    fs.truncateSync(child, fs.statSync(child).size - 1);
    for (const [id, endedAt] of [
      ["z-original", 10],
      ["a-continuation", 20],
    ] as const) {
      const launch = {
        ...h.launch,
        id,
        rootId: "z-original",
        createdAt: endedAt - 1,
        sessionFile: child,
        sessionId: childOwner.manager.getSessionId(),
      };
      write(path.join(base, id, "launch.json"), launch);
      write(path.join(base, id, "result.json"), {
        id,
        owner: launch.owner,
        status: "completed",
        endedAt,
      });
      fs.writeFileSync(path.join(base, id, "output.txt"), `Result ${id}`);
    }
    deliver(h.pi, h.context, notifications(h.context, base, h.launch.owner).notices);
    await h.session.waitForIdle();
    settle(h.launch.owner, h.context.hasPendingMessages());
    deliver(h.pi, h.context, notifications(h.context, base, h.launch.owner).notices);
    await h.session.waitForIdle();
    const ids = h.manager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "agent-completion"
          ? [record(entry.details).id]
          : [],
      );
    assert.deepEqual(ids, ["z-original", "a-continuation"]);

    const scan = () => {
      const { notices, outcome } = notifications(h.context, base, h.launch.owner);
      assert.equal(outcome.kind, "complete");
      return notices;
    };
    const scanError = () => {
      const { notices, outcome } = notifications(h.context, base, h.launch.owner);
      assert.deepEqual(notices, []);
      assert.equal(outcome.kind, "partial");
      assert.equal(
        outcome.retryRunIds.size,
        0,
        "bad JSON and foreign identities need file repairs",
      );
      return outcome.error;
    };
    assert.deepEqual(scan(), [], "settled history is observed after native publication");
    const opened = spy(fs, "openSync");
    const reads = spy(fs, "readSync");
    const stats = spy(fs, "statSync");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 10; i++) {
        assert.deepEqual(scan(), []);
      }
      assert.equal(opened.callCount, 0, "unchanged delivered history opens no run or journal file");
      assert.equal(reads.callCount, 0, "unchanged delivered history reads no bytes");
      assert.equal(
        stats.getCalls().filter((call) => call.args[0] === child).length,
        0,
        "ordinary settled history does not stat its child journal",
      );
    } finally {
      opened.restore();
      reads.restore();
      stats.restore();
      syncBuiltinESMExports();
    }

    const launchFile = path.join(base, "a-continuation", "launch.json");
    const savedLaunch = fs.readFileSync(launchFile, "utf8");
    write(launchFile, { ...record(JSON.parse(savedLaunch)), owner: "foreign" });
    assert.match(scanError().message, /Missing saved launch or foreign run owner/);
    fs.writeFileSync(launchFile, savedLaunch);
    assert.deepEqual(scan(), [], "restoring the warmed launch recovers without a second notice");

    const resultFile = path.join(base, "a-continuation", "result.json");
    const settled = fs.readFileSync(resultFile, "utf8");
    const stat = fs.statSync(resultFile);
    fs.writeFileSync(resultFile, settled.replace('"completed"', '"completed!'));
    fs.utimesSync(resultFile, stat.atime, stat.mtime);
    assert.ok(scanError() instanceof SyntaxError, "a same-size in-place edit is revalidated");
    write(resultFile, { id: "a-continuation", owner: "foreign", status: "completed", endedAt: 20 });
    assert.match(scanError().message, /Foreign canonical result identity/);
    write(resultFile, {
      id: "a-continuation",
      owner: h.launch.owner,
      status: "completed",
      endedAt: 20,
      accountingPending: { terminalCandidate: terminal, baseline },
    });
    assert.deepEqual(scan(), [], "the completion receipt still suppresses a second notice");
    assert.deepEqual(scan(), []);
    const pendingResult = fs.readFileSync(resultFile, "utf8");
    assert.ok("accountingPending" in record(JSON.parse(pendingResult)));
    assert.equal(record(JSON.parse(pendingResult)).status, "completed");
    assert.equal(
      fs.readFileSync(path.join(base, "a-continuation", "output.txt"), "utf8"),
      "Result a-continuation",
    );
    const parentEntries = h.manager.getEntries().length;
    const pendingOpens = spy(fs, "openSync");
    const pendingReads = spy(fs, "readSync");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 25; i++) {
        assert.deepEqual(scan(), []);
      }
      t.diagnostic(
        `unchanged pending polling: ${pendingOpens.callCount} opens, ${pendingReads.returnValues.reduce((total, bytes) => total + bytes, 0)} bytes`,
      );
      assert.equal(pendingReads.callCount, 0, "unchanged pending accounting reads no bytes");
      assert.equal(pendingOpens.callCount, 0, "unchanged pending accounting opens no files");
    } finally {
      pendingOpens.restore();
      pendingReads.restore();
      syncBuiltinESMExports();
    }
    const publishedJournal = fs.readFileSync(h.file, "utf8");
    const pendingReceipt = publishedJournal.indexOf('"customType":"agent-completion"');
    const withoutReceipts = publishedJournal.slice(
      0,
      publishedJournal.lastIndexOf("\n", pendingReceipt) + 1,
    );
    fs.writeFileSync(h.file, withoutReceipts);
    assert.deepEqual(
      scan().map((notice) => notice.id),
      ["z-original", "a-continuation"],
    );
    const unreceivedOpens = spy(fs, "openSync");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 5; i++) {
        const notices = scan();
        assert.deepEqual(
          notices.map((notice) => notice.id),
          ["z-original", "a-continuation"],
        );
        const pendingNotice = notices.find((notice) => notice.id === "a-continuation");
        const content = pendingNotice?.message.content;
        assert.ok(typeof content === "string");
        assert.match(content, /completed\. \nResult a-continuation/);
        const result = record(record(pendingNotice?.message.details).result);
        assert.deepEqual(result, record(JSON.parse(pendingResult)));
      }
      assert.equal(
        unreceivedOpens.getCalls().filter((call) => call.args[0] === child).length,
        0,
        "unchanged pending accounting without a receipt reuses its canonical snapshot",
      );
    } finally {
      unreceivedOpens.restore();
      syncBuiltinESMExports();
    }
    fs.writeFileSync(h.file, publishedJournal);
    assert.deepEqual(scan(), [], "restoring physical receipts suppresses notices again");

    function assertPendingRetry(reason: string, file = child) {
      const childOpens = spy(fs, "openSync");
      syncBuiltinESMExports();
      try {
        assert.deepEqual(scan(), [], "published completion never notifies again during repair");
        assert.ok(
          childOpens.getCalls().some((call) => call.args[0] === file),
          reason,
        );
        assert.ok("accountingPending" in record(JSON.parse(fs.readFileSync(resultFile, "utf8"))));
      } finally {
        childOpens.restore();
        syncBuiltinESMExports();
      }
    }
    const unpublished = fs.readFileSync(child, "utf8");
    const childStat = fs.statSync(child);
    fs.writeFileSync(child, unpublished.replace('"type":"session"', '"type":"sessioN"'));
    fs.utimesSync(child, childStat.atime, childStat.mtime);
    assertPendingRetry("same-size restored-mtime edits retry pending accounting");
    fs.writeFileSync(child + ".replacement", unpublished);
    fs.renameSync(child + ".replacement", child);
    assertPendingRetry("replacement inode retries pending accounting");
    fs.truncateSync(child, unpublished.lastIndexOf("\n") + 1);
    assertPendingRetry("truncation retries, but an absent terminal remains pending");
    SessionManager.open(child).appendCustomEntry("native-publication", {});
    assertPendingRetry("native publication retries even while the saved terminal remains absent");
    fs.renameSync(child, child + ".retained");
    assert.deepEqual(scan(), [], "missing billing journal does not hide canonical execution");
    assert.deepEqual(scan(), [], "known absence remains a valid pending dependency");
    fs.renameSync(child + ".retained", child);
    const failedStat = stub(fs, "statSync").callThrough();
    failedStat.withArgs(child).throws(new Error("Injected child metadata failure"));
    syncBuiltinESMExports();
    try {
      assertPendingRetry("failed metadata invalidates cached absence without hiding execution");
      assertPendingRetry("failed metadata cannot cache an unvalidated pending attempt");
    } finally {
      failedStat.restore();
      syncBuiltinESMExports();
    }
    assertPendingRetry("restoring a missing child journal retries accounting");
    const alternate = child + ".alternate";
    fs.copyFileSync(child, alternate);
    write(launchFile, { ...record(JSON.parse(savedLaunch)), sessionFile: alternate });
    assertPendingRetry("launch changes retry the selected child, not the cached path", alternate);
    fs.writeFileSync(launchFile, savedLaunch);
    assertPendingRetry("restored launch metadata is revalidated");
    write(resultFile, {
      ...record(JSON.parse(pendingResult)),
      accountingPending: { terminalCandidate: "not-yet-native", baseline: [] },
    });
    assertPendingRetry("result changes retry pending accounting without a child change");
    fs.writeFileSync(resultFile, pendingResult);
    assertPendingRetry("restored result metadata is revalidated");
    fs.writeFileSync(child, unpublished);
    assertPendingRetry("a restored valid terminal without LF is still unpublished");
    fs.appendFileSync(child, "\n");
    assert.deepEqual(scan(), []);
    const repaired = record(JSON.parse(fs.readFileSync(resultFile, "utf8")));
    assert.equal("accountingPending" in repaired, false, "repair retries after the receipt");
    assert.equal(repaired.terminalEntryId, terminal);
    assert.deepEqual(repaired.contributions, []);
    assert.equal(repaired.status, "completed");
    assert.equal(repaired.endedAt, 20);
    assert.equal(
      fs.readFileSync(path.join(base, "a-continuation", "output.txt"), "utf8"),
      "Result a-continuation",
    );
    assert.equal(
      h.manager.getEntries().length,
      parentEntries,
      "billing retries publish no messages or model turns",
    );
    assert.deepEqual(scan(), [], "the repaired result enters ordinary settled history");
    const settledChildStats = spy(fs, "statSync");
    syncBuiltinESMExports();
    try {
      assert.deepEqual(scan(), []);
      assert.equal(
        settledChildStats.getCalls().filter((call) => call.args[0] === child).length,
        0,
        "repaired history stops polling child metadata",
      );
    } finally {
      settledChildStats.restore();
      syncBuiltinESMExports();
    }

    fs.writeFileSync(h.file, withoutReceipts);
    assert.deepEqual(
      scan().map((notice) => notice.id),
      ["z-original", "a-continuation"],
      "removed receipts renotify unchanged history chronologically",
    );
  },
);

nodeTest(
  "subagent completions and non-blocking Overseer notes steer mid-tool-loop and never wait in followUp",
  async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "pi-agent-loop-steer-"));
    const agentDir = getPiAgentDir();
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const runId = "mid-loop-child";
    const childLaunch = {
      ...usageLaunch(path.join(root, "unused-child.jsonl")),
      id: runId,
      rootId: runId,
      owner,
      overseer: { enabled: true as const, judge: "auto" as const },
    };
    write(path.join(base, runId, "launch.json"), childLaunch);

    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir,
      sessionManager: manager,
      configure(pi) {
        agents(pi);
        pi.registerTool({
          name: "loop_step",
          label: "Loop step",
          description: "Simulate ongoing multi-turn parent tool work",
          parameters: Type.Object({ step: Type.Number() }),
          async execute(_callId, params) {
            return {
              content: [{ type: "text", text: `Completed step ${String(params.step)}` }],
              details: {},
            };
          },
        });
      },
    });
    const { session, faux } = native;
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });

    const steer = t.mock.method(session.agent, "steer");
    const followUp = t.mock.method(session.agent, "followUp");
    const seenPerTurn: Array<{ notes: number; completions: number }> = [];
    const countNotices = (context: TranscriptContext) => ({
      notes: context.messages.filter((message) =>
        JSON.stringify(message.content).includes("Non-blocking heads-up during active tool loop."),
      ).length,
      completions: context.messages.filter((message) =>
        JSON.stringify(message.content).includes("Mid-loop child finished."),
      ).length,
    });

    faux.setResponses([
      async () => {
        write(path.join(base, runId, "overseer-notes.json"), {
          version: 1,
          notes: [
            {
              id: "loop-note-1",
              runId,
              owner,
              at: Date.now(),
              model: "cloudflare-ai-gateway/claude-haiku-5-5",
              findings: [
                {
                  kind: "invented_constraint",
                  file: "src/loop.ts",
                  excerpt: "const guard = true;",
                  why: "Non-blocking heads-up during active tool loop.",
                  blocking: false,
                },
              ],
            },
          ],
        });
        fs.writeFileSync(path.join(base, runId, "output.txt"), "Mid-loop child finished.");
        write(path.join(base, runId, "result.json"), {
          id: runId,
          owner,
          status: "completed",
          endedAt: Date.now(),
        });
        await waitFor(
          () => steer.mock.callCount() >= 2,
          "both non-blocking note and completion steered before first tool boundary",
        );
        // Never stop with stopReason="stop": keep the parent in a continuous tool loop.
        return fauxAssistantMessage(fauxToolCall("loop_step", { step: 1 }), {
          stopReason: "toolUse",
        });
      },
      (context: TranscriptContext) => {
        seenPerTurn.push(countNotices(context));
        return fauxAssistantMessage(fauxToolCall("loop_step", { step: 2 }), {
          stopReason: "toolUse",
        });
      },
      (context: TranscriptContext) => {
        seenPerTurn.push(countNotices(context));
        return fauxAssistantMessage("Received both steered notices inside the active tool loop.");
      },
    ]);

    await session.prompt("Work continuously");
    await session.waitForIdle();

    assert.equal(followUp.mock.callCount(), 0, "notices must never queue in followUp");
    const steeredTypes = new Set(
      steer.mock.calls.map((call) => {
        const [msg] = call.arguments;
        return msg.role === "custom" ? msg.customType : undefined;
      }),
    );
    assert.ok(steeredTypes.has("overseer-note"), "non-blocking Overseer note must steer");
    assert.ok(steeredTypes.has("agent-completion"), "subagent completion must steer");
    assert.deepEqual(
      seenPerTurn,
      [
        { notes: 1, completions: 0 },
        { notes: 1, completions: 1 },
      ],
      "both notices must be delivered at consecutive tool boundaries before any stop turn",
    );
  },
);

nodeTest(
  "historical agent-inspection-receipt entries on disk still suppress redelivery",
  async (t) => {
    const h = await fixture(t);
    const base = path.join(h.launch.cwd, "runs");
    write(path.join(base, h.launch.id, "launch.json"), h.launch);
    write(path.join(base, h.launch.id, "result.json"), {
      id: h.launch.id,
      owner: h.launch.owner,
      status: "completed",
      endedAt: Date.now(),
    });
    const receiptId = h.manager.appendCustomEntry("agent-inspection-receipt", {
      version: 1,
      owner: h.launch.owner,
      id: h.launch.id,
      completed: true,
      entryId: "legacy-tool-result",
    });
    assert.equal(published(h.context, h.launch), receiptId);
    assert.deepEqual(notifications(h.context, base, h.launch.owner).notices, []);
  },
);
