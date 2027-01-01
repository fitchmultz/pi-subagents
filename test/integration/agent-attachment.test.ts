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
import { trackDirectoryArms } from "../support/agent-directory-watches.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, textAt } from "../support/assertions.ts";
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
        assert.equal(listed["total"], 0, "the recovered runtime admits normal controls");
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
  const rename = fs.renameSync;
  const publication = stub(fs, "renameSync").callsFake((source, target) => {
    rename(source, target);
    if (target === file) {
      throw new Error("Attachment failed after publication.");
    }
  });
  syncBuiltinESMExports();
  try {
    await native.session.bindExtensions({ mode: "print" });
  } finally {
    publication.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(errors, ["session_start: Attachment failed after publication."]);
  const attachment = read(file, attachmentSchema);
  assert.ok(attachment, "the real atomic write published ownership before the failure");
  assert.equal(attachment.attached, true);
  await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(errors, ["session_start: Attachment failed after publication."]);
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
    for (const [id, endedAt, output] of [
      ["later", 20, "I couldn't finish the assignment."],
      ["earlier", 10, "Literal earlier output"],
      ["missing", 30, undefined],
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
      if (output !== undefined) {
        fs.writeFileSync(path.join(base, id, "output.txt"), output);
      }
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
    assert.equal(listed["total"], 3, "the first needed tool sees the complete attached inventory");
    const receipts = () =>
      manager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "agent-completion" ? [entry] : [],
        );
    await until(() => receipts().length === 3, "timer publishes the recovered completions", 5_000);
    await native.session.waitForIdle();
    assert.deepEqual(
      receipts().map((entry) => record(entry.details)["id"]),
      ["earlier", "later", "missing"],
    );
    assert.deepEqual(
      receipts().map((entry) => entry.content),
      [
        "Agent run earlier: completed. For review.\nLiteral earlier output",
        "Agent run later: completed. For review.\nI couldn't finish the assignment.",
        "Agent run missing: completed. Reply unavailable. For review.\n",
      ],
    );
    const outstanding = async () => {
      const reply = await runs.execute("outstanding", { action: "unhandled" });
      return records(record(reply.details)["runs"]).map((row) => row["id"]);
    };
    assert.deepEqual(await outstanding(), ["earlier", "later", "missing"]);
    const reviewRow = async () => {
      const list = await runs.execute("list-reports", { action: "list" });
      const row = records(record(list.details)["runs"]).find((run) => run["id"] === "later");
      return { row, text: textAt(list.content) };
    };
    const pending = await reviewRow();
    assert.equal(pending.row?.["handled"], false);
    assert.match(pending.text, /^later completed .*\[unhandled\]/mu);
    const inspect = async (offset = 0) =>
      runs.execute("inspect-report", { action: "inspect", id: "later", offset });
    const report = await inspect();
    assert.equal(record(report.details)["handled"], false);
    assert.match(
      textAt(report.content),
      /\[unhandled\].*\n[\s\S]*I couldn't finish the assignment\./u,
    );
    assert.match(textAt((await inspect(2)).content), /\[unhandled\]/u);
    await native.session.waitForIdle();
    assert.deepEqual(await outstanding(), ["earlier", "later", "missing"]);
    assert.equal((await reviewRow()).row?.["handled"], false);
    await runs.execute("handled", { action: "handled", ids: ["earlier", "later"] });
    assert.deepEqual(await outstanding(), ["missing"]);
    const reviewed = await reviewRow();
    assert.equal(reviewed.row?.["handled"], true);
    assert.doesNotMatch(reviewed.text, /^later .*\[unhandled\]/mu);
    const inspected = await inspect();
    assert.equal(record(inspected.details)["handled"], true);
    assert.doesNotMatch(textAt(inspected.content), /\[unhandled\]/u);
    assert.equal(
      receipts().length,
      3,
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
  using watches = trackDirectoryArms(base);
  const errors = spy(console, "error");
  t.after(async () => {
    fs.chmodSync(base, 0o700);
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
  const resultFile = path.join(run, "result.json");
  await until(
    () =>
      watches.arms.some(
        ({ directory, targets }) =>
          directory === run && (process.platform !== "darwin" || targets?.has(resultFile) === true),
      ),
    "pending run watch is armed",
    5_000,
  );
  fs.chmodSync(base, 0);
  assert.throws(() => fs.statSync(run), { code: "EACCES" });
  await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
  // Reconciliation can report the owner failure before Darwin delivers a hint.
  const unreadable =
    process.platform === "darwin"
      ? "Agent completion reconciliation: EACCES:"
      : `Agent directory watch ${run}: EACCES:`;
  await until(
    () => notices.some((message) => message.includes(unreadable)),
    "the unreadable owner inventory is reported",
    5_000,
  );
  fs.chmodSync(base, 0o700);
  fs.writeFileSync(resultFile, "{");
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
          ? [record(entry.details)["id"]]
          : [],
      );
  await until(
    () => notices.some((message) => message.includes(resultFile)),
    "the malformed result is reported",
    5_000,
  );
  await until(() => delivered().includes(sibling), "a healthy sibling completes despite it", 5_000);
  assert.deepEqual(delivered(), [sibling]);
  await native.session.waitForIdle();
  const opens = spy(fs, "openSync");
  const scans = spy(fs, "readdirSync");
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    const result = opens.withArgs(resultFile);
    const history = scans.withArgs(base);
    const readsBeforeIdle = result.callCount;
    const listingsBeforeIdle = history.callCount;
    assert.ok(readsBeforeIdle > 0, "settlement reread the malformed result");
    t.mock.timers.tick(1_000);
    assert.equal(
      result.callCount,
      readsBeforeIdle,
      "an armed repair watch must not poll the result",
    );
    assert.equal(
      history.callCount,
      listingsBeforeIdle,
      "an armed repair watch must not poll all saved runs",
    );
  } finally {
    t.mock.timers.reset();
    opens.restore();
    scans.restore();
    syncBuiltinESMExports();
  }
  write(resultFile, { owner, id, status: "completed", endedAt: 20 });
  fs.writeFileSync(path.join(run, "output.txt"), "Recovered output");
  await until(() => delivered().includes(id), "the repaired run completes on retry", 5_000);
  assert.deepEqual(delivered(), [sibling, id]);
  assert.equal(errors.callCount, 0);
});
