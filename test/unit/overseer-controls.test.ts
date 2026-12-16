import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import {
  commandSchema,
  escalationResolutionSchema,
  overseerLiveContextSchema,
  overseerLiveStateSchema,
  type Escalation,
  type Launch,
} from "../../src/agent/contracts.ts";
import { deliver, notifications, settle } from "../../src/agent/notifications.ts";
import { OverseerController, overseerFromSettings } from "../../src/agent/overseer.ts";
import { EscalationPause, readEscalation } from "../../src/agent/overseer-pause.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { escalationReceipts, noteReceipts } from "../../src/agent/receipts.ts";
import { executeOwnerRuns, type OwnerRunContext } from "../../src/agent/run-controls.ts";
import { read, runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, record, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const reviewer = "openai/gpt-6-luna:medium";
const alternate = "google/gemini-4-hydrogen:medium";

nodeTest(
  "--overseer enables a disabled configuration; reviewer takes precedence over legacy judge",
  () => {
    const settings = { subagents: { overseer: { enabled: false, reviewer } } };
    assert.equal(overseerFromSettings(settings).enabled, false);
    const forced = overseerFromSettings(settings, true);
    assert.equal(forced.enabled, true);
    assert.equal(forced.judge, reviewer);
    assert.equal(
      overseerFromSettings({ subagents: { overseer: { judge: alternate } } }).judge,
      alternate,
    );
    assert.equal(
      overseerFromSettings({ subagents: { overseer: { reviewer, judge: alternate } } }).judge,
      reviewer,
    );
  },
);

function ownerSession() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-owner-"));
  return { base, manager: SessionManager.create(base, path.join(base, "sessions")) };
}

async function startController(
  t: TestContext,
  enabled = true,
  configure?: (pi: ExtensionAPI) => void,
) {
  const { base, manager } = ownerSession();
  let controller: OverseerController | undefined;
  const native = await createNativeSessionFixture({
    cwd: base,
    agentDir: base,
    sessionManager: manager,
    settings: { subagents: { overseer: { enabled, reviewer } } },
    configure: (pi) => {
      configure?.(pi);
      controller = new OverseerController(pi, () => base);
      controller.register();
    },
  });
  t.after(async () => {
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  assert.ok(controller);
  return { base, manager, controller, session: native.session, faux: native.faux };
}

nodeTest(
  "the registered --overseer flag applies on startup without overriding a saved branch toggle",
  async (t) => {
    const { session, controller } = await startController(t, false);
    const runner = session.extensionRunner;
    assert.equal(controller.current.enabled, false);
    assert.equal(runner.getFlags().get("overseer")?.type, "boolean");
    runner.setFlagValue("overseer", true);
    await runner.emit({ type: "session_start", reason: "startup" });
    assert.equal(controller.current.enabled, true);
    assert.equal(controller.current.judge, reviewer);
    await session.prompt("/overseer off");
    await runner.emit({ type: "session_start", reason: "reload" });
    assert.equal(controller.current.enabled, false);
  },
);

nodeTest(
  "/overseer-reviewer and /overseer-judge follow the active tree, configured /new defaults and resumed journal",
  async (t) => {
    const { base, manager, controller, session } = await startController(t);
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    const check = (enabled: boolean, judge: string) => {
      assert.equal(controller.current.enabled, enabled);
      assert.equal(controller.current.judge, judge);
      const live = read(path.join(base, "overseer.json"), overseerLiveStateSchema);
      assert.equal(live?.enabled, enabled);
      assert.equal(live.reviewer, judge);
      assert.equal(live.judge, judge);
      assert.equal(fs.existsSync(path.join(base, "overseer-context.json")), enabled);
    };
    check(true, reviewer);
    await session.prompt("Start the shared branch.");
    const root = manager.getLeafId();
    assert.ok(root !== null);
    await session.prompt(`/overseer-reviewer ${alternate}`);
    check(true, alternate);
    const a = manager.getLeafId();
    assert.ok(a !== null);
    await session.navigateTree(root, { summarize: false });
    check(true, reviewer);
    await session.prompt("/overseer-judge off");
    check(true, "off");
    await session.prompt("/overseer off");
    check(false, "off");
    const b = manager.getLeafId();
    assert.ok(b !== null);
    await session.navigateTree(a, { summarize: false });
    check(true, alternate);
    await session.navigateTree(b, { summarize: false });
    check(false, "off");

    manager.newSession();
    await session.extensionRunner.emit({
      type: "session_start",
      reason: "new",
      previousSessionFile: file,
    });
    check(true, reviewer);
    manager.setSessionFile(file);
    await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    check(false, "off");
  },
);

nodeTest(
  "live context includes the incoming owner request and completed ask_question answer before the next request",
  async (t) => {
    const { base, session, faux } = await startController(t, true, (pi) => {
      pi.registerTool({
        name: "ask_question",
        label: "Ask",
        description: "Record the owner's decision",
        parameters: obj({}),
        execute: async () => ({
          content: [{ type: "text", text: "Answered." }],
          details: { answers: [{ question: "Which command?", answer: "Use release." }] },
        }),
      });
    });
    const file = path.join(base, "overseer-context.json");
    const snapshots: (string | undefined)[] = [];
    faux.setResponses([
      () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        return fauxAssistantMessage([fauxToolCall("ask_question", {})], { stopReason: "toolUse" });
      },
      () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        return fauxAssistantMessage("Done.");
      },
    ]);
    await session.prompt("Keep the command names stable.");
    assert.match(snapshots[0] ?? "", /Keep the command names stable\./u);
    assert.match(snapshots[1] ?? "", /Q: Which command\?\nA: Use release\./u);
    await session.prompt("/overseer off");
    assert.equal(fs.existsSync(file), false);
    await session.prompt("/overseer on");
    assert.match(read(file, overseerLiveContextSchema)?.ownerContext ?? "", /Use release\./u);
  },
);

nodeTest("live context tracks mid-turn owner steering", async (t) => {
  const { base, session, faux } = await startController(t);
  const file = path.join(base, "overseer-context.json");
  let snapshot: string | undefined;
  faux.setResponses([
    async () => {
      await session.steer("Also keep the aliases.");
      return fauxAssistantMessage("First response.");
    },
    () => {
      snapshot = read(file, overseerLiveContextSchema)?.ownerContext;
      return fauxAssistantMessage("Done.");
    },
  ]);
  await session.prompt("Keep command names stable.");
  assert.match(snapshot ?? "", /Also keep the aliases\./u);
});

nodeTest("standing rules publish after journal admission and reset on a new session", async (t) => {
  const content = "Use the project's release script.";
  let includeRules = true;
  const { base, manager, session, controller } = await startController(t, true, (pi) => {
    pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
      if (includeRules) {
        systemPromptOptions.contextFiles.push({ path: path.join(ctx.cwd, "AGENTS.md"), content });
      }
    });
  });
  const file = path.join(base, "overseer-context.json");
  const rules = `### ${path.join(base, "AGENTS.md")}\n${content}`;
  const user = "Keep the command names stable.";
  const before = read(file, overseerLiveContextSchema);
  let atStart: typeof before;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_start") {
      atStart = read(file, overseerLiveContextSchema);
    }
  });
  await session.prompt(user);
  unsubscribe();
  assert.deepEqual(atStart, before);
  assert.equal(controller.currentStandingRules, rules);
  const live = read(file, overseerLiveContextSchema);
  assert.equal(live?.standingRules, rules);
  assert.equal(live.ownerContext?.includes(user), true);
  includeRules = false;
  await session.prompt("Continue without the release rule.");
  assert.equal(controller.currentStandingRules, undefined);
  assert.equal(read(file, overseerLiveContextSchema)?.standingRules, undefined);
  includeRules = true;
  await session.prompt("Restore the release rule.");
  assert.equal(controller.currentStandingRules, rules);
  manager.newSession();
  await session.extensionRunner.emit({ type: "session_start", reason: "new" });
  assert.equal(controller.currentStandingRules, undefined);
  const refreshed = read(file, overseerLiveContextSchema);
  assert.ok(refreshed);
  assert.equal(refreshed.standingRules, undefined);
  assert.equal(refreshed.ownerContext, undefined);
});

nodeTest("switching reviewer models cancels a review already running", async (t) => {
  const { session, faux } = await startController(t);
  const model = faux.getModel();
  await session.prompt(`/overseer-reviewer ${model.provider}/${model.id}`);
  await session.prompt("Hold the release.");
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<undefined>();
  faux.setResponses([
    async (_context, options) => {
      started.resolve(options?.signal);
      await release.promise;
      return fauxAssistantMessage('{"action":"ok","findings":[]}');
    },
  ]);
  const review = session.extensionRunner.emitToolCall({
    type: "tool_call",
    toolName: "bash",
    toolCallId: "review-push",
    input: { command: "git push origin feature" },
  });
  try {
    const signal = await Promise.race([
      started.promise,
      review.then(() => assert.fail("No review started")),
    ]);
    assert.equal(signal?.aborted, false);
    await session.prompt(`/overseer-reviewer ${alternate}`);
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve(undefined);
    await review;
  }
});

async function pausedRun(t: TestContext) {
  const { base, manager } = ownerSession();
  const owner = manager.getSessionId();
  const native = await createNativeSessionFixture({
    cwd: base,
    agentDir: base,
    sessionManager: manager,
  });
  const id = "child";
  const dir = runDirectory(base, id);
  const child = SessionManager.create(base, dir);
  const sessionFile = child.getSessionFile();
  assert.ok(sessionFile !== undefined);
  write(sessionFile, child.getHeader());
  const launch: Launch = {
    ...usageLaunch(sessionFile),
    id,
    rootId: id,
    owner,
    sessionId: child.getSessionId(),
    overseer: { enabled: true, judge: "auto" },
  };
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "admissions", `${id}.json`), {
    id,
    runId: id,
    action: "run",
    state: "accepted",
    at: Date.now(),
  });
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: "test-actor" });
  const checkpoint: Escalation = {
    id: "active-checkpoint",
    runId: id,
    owner,
    at: Date.now(),
    pauseNumber: 1,
    kind: "shape_check",
    summary: "Review the new fallback.",
    changedFiles: ["fallback.ts"],
    diffExcerpt: "+fallback()",
    diffDigest: "tree-under-review",
    since: "entry",
  };
  const stop = new AbortController();
  const answer = new EscalationPause(id).wait(base, checkpoint, () => false, {
    signal: stop.signal,
  });
  t.after(async () => {
    stop.abort();
    await answer;
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const ctx: OwnerRunContext = {
    base,
    owner,
    ctx: native.context,
    shutdown: stop.signal,
    activeOverseer: () => launch.overseer,
    scanCompletions: () => undefined,
    report: (message) => assert.fail(message),
  };
  const resolution = path.join(dir, "escalation-resolution.json");
  const assertOpen = () => {
    assert.deepEqual(readEscalation(path.join(dir, "escalation.json")), checkpoint);
    assert.equal(fs.existsSync(resolution), false);
  };
  assertOpen();
  return { ctx, native, manager, dir, id, checkpoint, resolution, answer, assertOpen };
}

nodeTest(
  "only continue accepts checkpointId, and a stale ID cannot answer the active pause",
  async (t) => {
    const { ctx, id, checkpoint, assertOpen } = await pausedRun(t);
    for (const action of ["list", "inspect", "stop"] as const) {
      await assert.rejects(
        executeOwnerRuns(ctx, { action, checkpointId: checkpoint.id }),
        /checkpointId is only supported with action: "continue"/u,
      );
    }
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id, checkpointId: "stale" }),
      /Checkpoint stale does not match active pause active-checkpoint.*agent_runs\(\{ action: "continue", id: "child", checkpointId: "active-checkpoint" \}\).*add prompt/u,
    );
    assertOpen();
  },
);

for (const parent of ["native", "external"] as const) {
  nodeTest(
    `${parent} parents must name the checkpoint to release a pause, even when steering`,
    async (t) => {
      const { ctx: native, id, checkpoint, dir, assertOpen } = await pausedRun(t);
      const ctx = parent === "native" ? native : { ...native, ctx: undefined };
      await assert.rejects(
        executeOwnerRuns(ctx, { action: "continue", id }),
        /Review the new fallback\.[\s\S]*checkpointId: "active-checkpoint"/u,
      );
      assertOpen();
      const prompt = "Also cover empty input.";
      const reply = await executeOwnerRuns(ctx, { action: "continue", id, prompt });
      assertOpen();
      const receipt = text(record(reply.details).note);
      assert.ok(receipt.includes(`checkpointId: "${checkpoint.id}"`));
      assert.ok(receipt.includes(checkpoint.summary));
      const model = json(textAt(reply.content));
      assert.equal(model.checkpointId, checkpoint.id);
      assert.match(
        text(model.note),
        /queued[\s\S]*agent_runs\(\{ action: "continue", id: "child", checkpointId: "active-checkpoint" \}\)/u,
      );
      const commandId = text(record(reply.details).command);
      const command = read(path.join(dir, "commands", `${commandId}.json`), commandSchema);
      assert.equal(command?.action, "steer");
      assert.equal(command.runId, id);
      assert.equal(command.prompt, prompt);
    },
  );
}

for (const verdict of ["approved", "steered"] as const) {
  nodeTest(
    `continue with a matching checkpointId releases the waiting child as ${verdict}`,
    async (t) => {
      const { ctx, id, checkpoint, resolution, answer } = await pausedRun(t);
      const prompt = "Restore the fallback.";
      const input = { action: "continue" as const, id, checkpointId: checkpoint.id };
      const reply = await executeOwnerRuns(
        ctx,
        verdict === "approved" ? input : { ...input, prompt },
      );
      assert.equal(json(textAt(reply.content)).checkpointId, checkpoint.id);
      const saved = read(resolution, escalationResolutionSchema);
      assert.equal(saved?.escalationId, checkpoint.id);
      assert.equal(saved.verdict, verdict);
      const result = await answer;
      assert.equal(result.verdict, verdict);
      if (verdict === "approved") {
        assert.equal(saved.diffDigest, checkpoint.diffDigest);
        assert.deepEqual(result.commands, []);
      } else {
        const commandId = text(record(reply.details).command);
        assert.deepEqual(saved.steer, { id: commandId, prompt });
        assert.equal(saved.diffDigest, undefined);
        assert.deepEqual(
          result.commands.map((c) => [c.id, c.prompt]),
          [[commandId, prompt]],
        );
      }
      await assert.rejects(
        executeOwnerRuns(ctx, input),
        /checkpoint active-checkpoint is already closed/u,
      );
    },
  );
}

nodeTest(
  "/tree scopes pause and note delivery to the active branch's native receipts",
  async (t) => {
    const { ctx, id, checkpoint, native, manager, dir, assertOpen, answer } = await pausedRun(t);
    const { owner, base } = ctx;
    const { session } = native;
    await session.prompt("Shared history.");
    const root = manager.getLeafId();
    assert.ok(root !== null);
    await session.prompt("Branch A.");
    write(path.join(dir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "ci-note",
          runId: id,
          owner,
          at: Date.now(),
          model: "overseer-tripwire",
          summary: "Prefer targeted tests.",
          findings: [],
        },
      ],
    });
    const pending = () => notifications(native.context, base, owner).notices;
    const notices = pending();
    const expected = [`escalation:${checkpoint.id}`, "note:ci-note"];
    assert.deepEqual(
      notices.map((notice) => notice.id),
      expected,
    );
    deliver(native.pi, native.context, notices);
    await session.waitForIdle();
    settle(owner, false);
    const a = manager.getLeafId();
    assert.ok(a !== null);
    assert.deepEqual([...escalationReceipts(manager, owner)], [checkpoint.id]);
    assert.deepEqual([...noteReceipts(manager, owner)], ["ci-note"]);
    assert.deepEqual(pending(), []);

    await session.navigateTree(root, { summarize: false });
    await session.prompt("Branch B.");
    assert.deepEqual([...escalationReceipts(manager, owner)], []);
    assert.deepEqual([...noteReceipts(manager, owner)], []);
    assert.deepEqual(
      pending().map((notice) => notice.id),
      expected,
    );
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id }),
      /checkpointId: "active-checkpoint"/u,
    );
    assertOpen();
    await session.navigateTree(a, { summarize: false });
    assert.deepEqual(pending(), []);
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id }),
      /checkpointId: "active-checkpoint"/u,
    );
    assertOpen();
    await executeOwnerRuns(ctx, { action: "continue", id, checkpointId: checkpoint.id });
    assert.equal((await answer).verdict, "approved");
  },
);
