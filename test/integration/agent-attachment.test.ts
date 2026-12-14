import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spy, stub } from "sinon";
import agents from "../../src/agent/index.ts";
import { attachmentSchema } from "../../src/agent/contracts.ts";
import { ownerDirectory, read, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";
import { until } from "../support/observation-child.ts";

for (const recover of [true, false]) {
  nodeTest(
    `a failed native attachment ${recover ? "can attach after filesystem recovery" : "can shut down without replaying its error"}`,
    async (t) => {
      const root = fs.mkdtempSync(path.join(tmpdir(), "agent-attachment-recovery-"));
      const manager = SessionManager.create(root, path.join(root, "sessions"));
      const base = ownerDirectory(getPiAgentDir(), manager.getSessionId());
      fs.mkdirSync(path.dirname(base), { recursive: true });
      fs.writeFileSync(base, "Attachment directory is temporarily unavailable.");
      const native = await createNativeSessionFixture({
        cwd: root,
        agentDir: getPiAgentDir(),
        sessionManager: manager,
        configure: agents,
        bindExtensions: false,
      });
      const errors: string[] = [];
      const unsubscribe = native.session.extensionRunner.onError((error) => {
        errors.push(`${error.event}: ${error.error}`);
      });
      t.after(async () => {
        fs.rmSync(base, { recursive: true, force: true });
        await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        unsubscribe();
        await native.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      });
      await native.session.bindExtensions({ mode: "print" });
      assert.equal(errors.length, 1);
      assert.match(errors[0] ?? "", /session_start: EEXIST:/);
      const reported = [...errors];
      fs.unlinkSync(base);
      if (recover) {
        await native.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
        const runs = native.session.agent.state.tools.find((tool) => tool.name === "agent_runs");
        assert.ok(runs);
        const listed = record((await runs.execute("recovered-list", { action: "list" })).details);
        assert.equal(listed.total, 0, "the recovered runtime admits normal controls");
        const attachment = read(path.join(base, "attachment.json"), attachmentSchema);
        assert.ok(attachment, "the recovered runtime publishes a new attachment on first use");
        assert.equal(attachment.attached, true);
      }
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.deepEqual(
        errors,
        reported,
        "the completed failure must not poison later lifecycle work",
      );
      if (recover) {
        assert.equal(read(path.join(base, "attachment.json"), attachmentSchema)?.attached, false);
      }
    },
  );
}

nodeTest("shutdown releases ownership published by a failed attachment", async (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "agent-attachment-published-"));
  const manager = SessionManager.create(root, path.join(root, "sessions"));
  const base = ownerDirectory(getPiAgentDir(), manager.getSessionId());
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const file = path.join(base, "attachment.json");
  const native = await createNativeSessionFixture({
    cwd: root,
    agentDir: getPiAgentDir(),
    sessionManager: manager,
    configure: agents,
    bindExtensions: false,
  });
  const errors: string[] = [];
  const unsubscribe = native.session.extensionRunner.onError((error) => {
    errors.push(`${error.event}: ${error.error}`);
  });
  t.after(async () => {
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    unsubscribe();
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const remove = fs.rmSync;
  const cleanup = stub(fs, "rmSync").callsFake((target, options) => {
    remove(target, options);
    if (typeof target === "string" && target.startsWith(`${file}.`) && target.endsWith(".tmp")) {
      throw new Error("Attachment cleanup failed after publication.");
    }
  });
  syncBuiltinESMExports();
  try {
    await native.session.bindExtensions({ mode: "print" });
  } finally {
    cleanup.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(errors, ["session_start: Attachment cleanup failed after publication."]);
  const attachment = read(file, attachmentSchema);
  assert.ok(attachment, "the real atomic write published ownership before cleanup failed");
  assert.equal(attachment.attached, true);
  await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(errors, ["session_start: Attachment cleanup failed after publication."]);
  const released = read(file, attachmentSchema);
  assert.equal(released?.attached, false);
  assert.equal(
    released.generation,
    attachment.generation,
    "release retains the failed attempt's generation",
  );
});

nodeTest(
  "native session_start publishes ownership without scanning runs, then tools and timer recover the backlog",
  async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "agent-attachment-"));
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    manager.appendMessage({ role: "user", content: "Synthetic owner", timestamp: 1 });
    const owner = manager.getSessionId();
    const base = ownerDirectory(getPiAgentDir(), owner);
    for (const [id, endedAt] of [
      ["later", 20],
      ["earlier", 10],
    ] as const) {
      write(path.join(base, id, "launch.json"), {
        ...usageLaunch(path.join(root, "unused-child.jsonl")),
        owner,
        id,
        rootId: id,
        createdAt: endedAt - 1,
      });
      write(path.join(base, id, "result.json"), {
        owner,
        id,
        status: "completed",
        endedAt,
      });
      fs.writeFileSync(path.join(base, id, "output.txt"), `Literal ${id} output`);
    }
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: getPiAgentDir(),
      sessionManager: manager,
      configure: agents,
      bindExtensions: false,
    });
    t.after(async () => {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    });
    const scans = spy(fs, "readdirSync");
    syncBuiltinESMExports();
    try {
      await native.session.bindExtensions({ mode: "print" });
      const attachment = read(path.join(base, "attachment.json"), attachmentSchema);
      assert.ok(attachment);
      assert.equal(attachment.attached, true);
      assert.equal(attachment.pid, process.pid);
      assert.ok(attachment.generation.length > 0);
      assert.equal(
        scans.withArgs(base).callCount,
        0,
        "run inventory must not block the awaited native session_start boundary",
      );
    } finally {
      scans.restore();
      syncBuiltinESMExports();
    }
    const runs = native.session.agent.state.tools.find((tool) => tool.name === "agent_runs");
    assert.ok(runs);
    const listed = record((await runs.execute("first-list", { action: "list" })).details);
    assert.equal(listed.total, 2, "the first needed tool sees the complete attached inventory");
    const receipts = () =>
      manager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "agent-completion" ? [entry] : [],
        );
    await until(() => receipts().length === 2, "timer publishes the recovered completions", 5_000);
    await native.session.waitForIdle();
    assert.deepEqual(
      receipts().map((entry) => record(entry.details).id),
      ["earlier", "later"],
    );
    assert.deepEqual(
      receipts().map((entry) => entry.content),
      [
        `Agent run earlier: completed. \nLiteral earlier output\nNative journal: ${path.join(root, "unused-child.jsonl")}`,
        `Agent run later: completed. \nLiteral later output\nNative journal: ${path.join(root, "unused-child.jsonl")}`,
      ],
    );
    await runs.execute("after-recovery", { action: "inspect", id: "earlier" });
    await native.session.waitForIdle();
    assert.equal(
      receipts().length,
      2,
      "explicit reconciliation does not duplicate native receipts",
    );
  },
);

nodeTest(
  "recurring reconciliation errors report once, retry, and report again after recovery",
  async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "agent-reporting-"));
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const base = ownerDirectory(getPiAgentDir(), manager.getSessionId());
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: getPiAgentDir(),
      sessionManager: manager,
      configure: agents,
    });
    fs.chmodSync(base, 0);
    assert.throws(() => fs.readdirSync(base), { code: "EACCES" });
    const scans = spy(fs, "readdirSync");
    syncBuiltinESMExports();
    const errors = spy(console, "error");
    t.after(async () => {
      fs.chmodSync(base, 0o700);
      scans.restore();
      syncBuiltinESMExports();
      errors.restore();
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    });
    const reports = () =>
      errors.args.filter(([message]) =>
        String(message).includes("Agent completion reconciliation: EACCES:"),
      ).length;
    await until(
      () => scans.withArgs(base).callCount >= 3,
      "reconciliation retries the failed directory",
      5_000,
    );
    assert.equal(reports(), 1);
    fs.chmodSync(base, 0o700);
    await until(
      () =>
        scans
          .withArgs(base)
          .getCalls()
          .some((call) => call.exception === undefined),
      "successful reconciliation",
      5_000,
    );
    // Explicit native settlement requests another scan after the recovered pass.
    fs.chmodSync(base, 0);
    await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    await until(() => reports() === 2, "a new failure episode is reported", 5_000);
  },
);

nodeTest(
  "native UI context receives one reconciliation notice instead of terminal output",
  async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "agent-ui-reporting-"));
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const base = ownerDirectory(getPiAgentDir(), manager.getSessionId());
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: getPiAgentDir(),
      sessionManager: manager,
      configure: agents,
      bindExtensions: false,
    });
    const notices: string[] = [];
    const ui = native.session.extensionRunner.getUIContext();
    await native.session.bindExtensions({
      mode: "rpc",
      uiContext: {
        ...ui,
        notify: (message) => {
          notices.push(message);
        },
      },
    });
    fs.chmodSync(base, 0);
    assert.throws(() => fs.readdirSync(base), { code: "EACCES" });
    const scans = spy(fs, "readdirSync");
    syncBuiltinESMExports();
    const errors = spy(console, "error");
    t.after(async () => {
      fs.chmodSync(base, 0o700);
      scans.restore();
      syncBuiltinESMExports();
      errors.restore();
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    });
    await until(
      () => scans.withArgs(base).callCount >= 3,
      "reconciliation retries while UI is attached",
      5_000,
    );
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /Agent completion reconciliation: EACCES:/);
    assert.equal(errors.callCount, 0);
  },
);

nodeTest("an unreadable watched run reports safely and resumes completion recovery", async (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "agent-watch-reporting-"));
  const manager = SessionManager.create(root, path.join(root, "sessions"));
  const owner = manager.getSessionId();
  const base = ownerDirectory(getPiAgentDir(), owner);
  const id = "pending-run";
  const run = path.join(base, id);
  write(path.join(run, "launch.json"), {
    ...usageLaunch(path.join(root, "unused-child.jsonl")),
    owner,
    id,
    rootId: id,
  });
  const native = await createNativeSessionFixture({
    cwd: root,
    agentDir: getPiAgentDir(),
    sessionManager: manager,
    configure: agents,
    bindExtensions: false,
  });
  const notices: string[] = [];
  const ui = native.session.extensionRunner.getUIContext();
  const watches = spy(fs, "watch");
  const errors = spy(console, "error");
  syncBuiltinESMExports();
  t.after(async () => {
    fs.chmodSync(base, 0o700);
    watches.restore();
    syncBuiltinESMExports();
    errors.restore();
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await native.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  });
  await native.session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...ui,
      notify: (message) => {
        notices.push(message);
      },
    },
  });
  await until(() => watches.withArgs(run).callCount > 0, "pending run watch is armed", 5_000);
  fs.chmodSync(base, 0);
  assert.throws(() => fs.statSync(run), { code: "EACCES" });
  await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
  await until(
    () => notices.some((message) => message.includes(`Agent directory watch ${run}: EACCES:`)),
    "the watched-directory failure is reported",
    5_000,
  );
  fs.chmodSync(base, 0o700);
  fs.writeFileSync(path.join(run, "result.json"), "{");
  const sibling = "healthy-run";
  write(path.join(base, sibling, "launch.json"), {
    ...usageLaunch(path.join(root, "sibling.jsonl")),
    owner,
    id: sibling,
    rootId: sibling,
  });
  write(path.join(base, sibling, "result.json"), {
    owner,
    id: sibling,
    status: "completed",
    endedAt: 30,
  });
  const delivered = () =>
    manager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "agent-completion"
          ? [record(entry.details).id]
          : [],
      );
  await until(
    () => notices.some((message) => message.includes(path.join(run, "result.json"))),
    "the malformed result is reported",
    5_000,
  );
  await until(() => delivered().includes(sibling), "a healthy sibling completes despite it", 5_000);
  assert.deepEqual(delivered(), [sibling]);
  await native.session.waitForIdle();
  const scans = spy(fs, "readdirSync");
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    const history = scans.withArgs(base);
    const before = history.callCount;
    assert.ok(before > 0, "settlement reconciled the malformed run");
    t.mock.timers.tick(1_000);
    assert.equal(history.callCount, before, "an armed repair watch must not poll all saved runs");
  } finally {
    t.mock.timers.reset();
    scans.restore();
    syncBuiltinESMExports();
  }
  write(path.join(run, "result.json"), { owner, id, status: "completed", endedAt: 20 });
  fs.writeFileSync(path.join(run, "output.txt"), "Recovered output");
  await until(() => delivered().includes(id), "the repaired run completes on retry", 5_000);
  assert.deepEqual(delivered(), [sibling, id]);
  assert.equal(errors.callCount, 0);
});
