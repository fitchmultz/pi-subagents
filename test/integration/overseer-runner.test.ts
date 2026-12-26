import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import {
  admissionSchema,
  escalationSchema,
  launchSchema,
  resultSchema,
  waitingSchema,
  type Escalation,
  type Launch,
  type Result,
} from "../../src/agent/contracts.ts";
import { OVERSEER_CORRECTION, resolveActiveEscalation } from "../../src/agent/overseer-pause.ts";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { actor, alive, ensureActor, ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { stopRun } from "../../src/agent/shutdown.ts";
import {
  enqueue,
  ownerDirectory,
  read,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { deliver, notifications, settle } from "../../src/agent/notifications.ts";
import { captureOwnerBranchContext, captureOwnerContext } from "../../src/agent/overseer.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { record, text } from "../support/assertions.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE_ENTRY = path.join(REPO_ROOT, "test/fixtures/overseer-steer-provider.ts");
// findPackageJSON with a bare specifier bypasses the fork runner's resolution
// hook. Pass the selected module URL so the child uses the parent's actual SDK.
const SDK_ROOT = path.dirname(
  text(findPackageJSON(import.meta.resolve("@earendil-works/pi-coding-agent"))),
);

async function until<T>(
  readValue: () => T | undefined,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = readValue();
    if (value !== undefined) {
      return value;
    }
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeGitRepo(t: TestContext): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-int-"));
  deferCleanup(t, () => removeTempDir(repo));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "timer.ts"), "export const INTERVAL_MS = 0;\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
  return repo;
}

function holdGitSnapshot(repo: string, mode: "entry" | "exit" | "timeout" | "stop") {
  const marker = (name: string) => path.join(repo, ".git", name);
  fs.writeFileSync(marker("audit-mode"), mode);
  fs.writeFileSync(
    marker("audit-fsmonitor"),
    `#!/bin/sh
if [ -e .git/arm-git ]; then
  rm .git/arm-git
  echo $$ > .git/git-blocked
  while [ ! -e .git/release-git ]; do sleep 0.05; done
fi
exit 1
`,
    { mode: 0o700 },
  );
  execFileSync("git", ["config", "core.fsmonitor", marker("audit-fsmonitor")], { cwd: repo });
  return {
    marker,
    arm: () => fs.writeFileSync(marker("arm-git"), ""),
    release: () => fs.writeFileSync(marker("release-git"), ""),
    wait: (name: string) => until(() => fs.existsSync(marker(name)) || undefined, name, 8_000),
  };
}

async function launchChild(
  t: TestContext,
  options: {
    readonly repo: string;
    readonly explicitCwd?: boolean;
    readonly worktree?: string;
    readonly prompt: string;
    readonly model?: string;
    readonly thinking?: Launch["thinking"];
    readonly readOnly?: boolean;
    readonly judge?: string;
    readonly structuralCheckpoints?: boolean;
    readonly ownerContext?: string | undefined;
    readonly owner?: string;
    readonly laneReuse?: boolean;
    readonly overseerDisabled?: boolean;
  },
) {
  const owner = options.owner ?? "owner-int";
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-agent-"));
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true });
  const skepticLog = path.join(base, "skeptic.log");
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [
        FIXTURE_ENTRY,
        path.join(REPO_ROOT, "test/fixtures/native-execution-cwd-owner.ts"),
      ],
      defaultProjectTrust: "always",
      retry: { enabled: false },
      compaction: { enabled: false },
      ...(options.prompt === "CODEMODE_ONLY"
        ? { defaultTools: ["+codemode"], codemode: { mode: "only" } }
        : {}),
    }),
  );

  const prevRepo = process.env.OVERSEER_TEST_REPO;
  const prevLog = process.env.OVERSEER_TEST_SKEPTIC_LOG;
  const prevLane = process.env.OVERSEER_TEST_LANE_REUSE;
  process.env.OVERSEER_TEST_REPO = options.worktree ?? options.repo;
  process.env.OVERSEER_TEST_SKEPTIC_LOG = skepticLog;
  if (options.laneReuse === true) {
    process.env.OVERSEER_TEST_LANE_REUSE = "1";
  } else {
    delete process.env.OVERSEER_TEST_LANE_REUSE;
  }
  t.after(() => {
    if (prevRepo === undefined) {
      delete process.env.OVERSEER_TEST_REPO;
    } else {
      process.env.OVERSEER_TEST_REPO = prevRepo;
    }
    if (prevLog === undefined) {
      delete process.env.OVERSEER_TEST_SKEPTIC_LOG;
    } else {
      process.env.OVERSEER_TEST_SKEPTIC_LOG = prevLog;
    }
    if (prevLane === undefined) {
      delete process.env.OVERSEER_TEST_LANE_REUSE;
    } else {
      process.env.OVERSEER_TEST_LANE_REUSE = prevLane;
    }
  });

  publishAttachment(base, ownIdentity(), randomUUID(), false);
  const id = randomUUID();
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manager = SessionManager.create(options.repo, dir);
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile !== undefined);
  fs.writeFileSync(sessionFile, `${JSON.stringify(manager.getHeader())}\n`, { mode: 0o600 });

  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd: options.repo,
    explicitCwd: options.explicitCwd === true,
    agentDir,
    sdk: SDK_ROOT,
    entry: path.join(REPO_ROOT, "src/agent/index.ts"),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: options.prompt,
    context: "fresh",
    provider: "overseer-fixture",
    model: options.model ?? "native-overseer",
    thinking: options.thinking ?? "off",
    trusted: true,
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.ownerContext !== undefined ? { ownerContext: options.ownerContext } : {}),
    ...(options.overseerDisabled === true
      ? {}
      : {
          overseer: {
            enabled: true,
            judge: options.judge ?? "overseer-skeptic-fixture/grounded-skeptic",
            ...(options.structuralCheckpoints === true ? { structuralCheckpoints: true } : {}),
          },
        }),
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch, true);
  enqueue(base, launch, { action: "run" });
  const controller = new AbortController();
  deferCleanup(t, async () => {
    controller.abort();
    const notices: string[] = [];
    try {
      stopRun(base, launch, (message) => {
        notices.push(message);
      });
    } catch {
      // Child already stopped or cleaned up.
    }
    await delay(100);
    removeTempDir(agentDir);
  });
  await ensureActor(base, launch, controller.signal);

  const readEsc = (): Escalation | undefined =>
    read(path.join(dir, "escalation.json"), escalationSchema);
  const readRes = (): Result | undefined => read(path.join(dir, "result.json"), resultSchema);
  const readOut = (): string =>
    fs.existsSync(path.join(dir, "output.txt"))
      ? fs.readFileSync(path.join(dir, "output.txt"), "utf8")
      : "";
  return { base, dir, launch, manager, skepticLog, readEsc, readRes, readOut };
}

function resolveOrderedSteers(
  t: TestContext,
  run: Awaited<ReturnType<typeof launchChild>>,
  checkpointId: string,
) {
  // Stage ordinary steers on both sides of the resolution timestamp while paused.
  // Control only the sender's clock so neither admission depends on watcher timing.
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const earlier = enqueue(run.base, run.launch, {
    action: "steer",
    prompt: "FIX_INTERVAL_TO_30S",
  });
  t.mock.timers.setTime(now + 2);
  const later = enqueue(run.base, run.launch, { action: "steer", prompt: "REPORT_INTERVAL" });
  t.mock.timers.setTime(now + 1);
  const steer = { id: randomUUID(), prompt: "FIX_INTERVAL_TO_60S" };
  assert.ok(resolveActiveEscalation(run.base, run.launch, "approved", steer, checkpointId));
  t.mock.timers.reset();
  enqueue(run.base, run.launch, { action: "steer", prompt: steer.prompt, id: steer.id });
  return [earlier, steer.id, later];
}

const expectedSteers = ["FIX_INTERVAL_TO_30S", "FIX_INTERVAL_TO_60S", "REPORT_INTERVAL"];
const steerMarkers = /FIX_INTERVAL_TO_\d+S|REPORT_INTERVAL/gu;

function assertOrderedSteers(run: Awaited<ReturnType<typeof launchChild>>) {
  const worker = fs.readFileSync(`${run.skepticLog}.worker`, "utf8");
  assert.deepEqual(worker.match(steerMarkers), expectedSteers);
  assert.ok(worker.includes("Parent agent checkpoint correction:\\nFIX_INTERVAL_TO_60S"));
  assert.match(worker, /assignment and steers.*parent agent.*not direct user authorization/u);
  const journal = SessionManager.open(run.launch.sessionFile)
    .getBranch()
    .flatMap((entry) => {
      if (entry.type === "message" && entry.message.role === "user") {
        return JSON.stringify(entry.message.content).match(steerMarkers) ?? [];
      }
      return entry.type === "custom_message" && entry.customType === OVERSEER_CORRECTION
        ? [text(entry.content)]
        : [];
    });
  assert.deepEqual(journal, [
    "FIX_INTERVAL_TO_30S",
    "Parent agent checkpoint correction:\nFIX_INTERVAL_TO_60S",
    "REPORT_INTERVAL",
  ]);
}

for (const mode of ["wake", "silent", "ordered"]) {
  const wake = mode === "wake";
  nodeTest(
    mode === "ordered"
      ? "silent background completion preserves earlier guidance, correction and later guidance in the worker and journal"
      : `Overseer waits for background work before final review ${wake ? "with" : "without"} a wake turn`,
    {
      skip:
        !("getBackgroundWork" in AgentSession.prototype) && "requires background work reporting",
    },
    async (t) => {
      const repo = makeGitRepo(t);
      const marker = path.join(repo, ".git", wake ? "release-job" : "silent-work");
      if (!wake) {
        fs.writeFileSync(marker, "");
      }
      const run = await launchChild(t, {
        repo,
        prompt: wake ? "PROMOTE_SKEPTIC_WRITE START_JOB" : "PROMOTE_SKEPTIC_WRITE",
        laneReuse: true,
      });
      const waiting = await until(
        () =>
          read(path.join(run.dir, "waiting.json"), waitingSchema) ?? run.readEsc() ?? run.readRes(),
        "child waits on owned work before any final review",
      );
      assert.ok("work" in waiting, JSON.stringify(waiting));
      assert.equal(fs.existsSync(run.skepticLog), false);
      if (wake) {
        fs.writeFileSync(marker, "");
      } else {
        fs.writeFileSync(path.join(repo, "job.txt"), "done\n");
        fs.rmSync(marker);
      }
      const paused = await until(
        () => run.readEsc() ?? run.readRes(),
        "review after background work",
      );
      assert.ok("kind" in paused, JSON.stringify(paused));
      assert.equal(paused.kind, "skeptic");
      assert.deepEqual(paused.changedFiles, ["job.txt", "src/timer.ts"]);
      if (wake) {
        resolveActiveEscalation(run.base, run.launch, "approved");
      } else if (mode === "ordered") {
        resolveOrderedSteers(t, run, paused.id);
      } else {
        resolveActiveEscalation(run.base, run.launch, "steered", {
          id: randomUUID(),
          prompt: "FIX_INTERVAL_TO_60S",
        });
      }
      const result = await until(run.readRes, "completion after review");
      assert.equal(result.status, "completed", result.error);
      if (wake) {
        assert.match(run.readOut(), /LANE_REPLY/u);
      } else {
        if (mode === "ordered") {
          assertOrderedSteers(run);
        }
        assert.equal(
          fs.readFileSync(path.join(repo, "src/timer.ts"), "utf8"),
          "export const INTERVAL_MS = 60_000;\n",
        );
      }
    },
  );
}

nodeTest(
  "a codemode-only child reviews a nested edit in the newly selected repo mid-run",
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    fs.writeFileSync(path.join(worktree, "preexisting.md"), "Already present.\n");
    const run = await launchChild(t, {
      repo,
      worktree,
      prompt: "CODEMODE_ONLY",
      judge: "off",
      structuralCheckpoints: true,
    });
    const boundary = await until(() => run.readEsc() ?? run.readRes(), "nested edit review");
    assert.ok("kind" in boundary, JSON.stringify(boundary));
    assert.equal(boundary.kind, "shape_check");
    assert.equal(boundary.reviewedWorktree, fs.realpathSync(worktree));
    assert.deepEqual(boundary.changedFiles, ["nested.md"]);
    resolveActiveEscalation(run.base, run.launch, "approved");
    const result = await until(run.readRes, "settled child");
    assert.equal(result.status, "completed", result.error);
    assert.deepEqual(result.changedFiles, ["nested.md"]);
    assert.equal(run.readOut(), "FINISHED_NESTED_EDIT");
  },
);

for (const enabled of [true, false]) {
  nodeTest(
    `continuation refreshes owner decisions with Overseer initially ${enabled ? "on" : "off"}`,
    async (t) => {
      const repo = makeGitRepo(t);
      const manager = SessionManager.inMemory(repo);
      const owner = await createNativeSessionFixture({
        cwd: repo,
        agentDir: path.join(repo, ".git"),
        sessionManager: manager,
      });
      t.after(owner.dispose);
      manager.appendMessage({ role: "user", content: "Use a red button.", timestamp: 1 });
      const run = await launchChild(t, {
        repo,
        prompt: "LANE_IDLE_PREP",
        laneReuse: true,
        owner: manager.getSessionId(),
        overseerDisabled: !enabled,
        ...(enabled ? { ownerContext: captureOwnerContext(manager) } : {}),
      });
      assert.equal((await until(run.readRes, "initial completion")).status, "completed");
      const file = path.join(run.dir, "launch.json");
      const original = fs.readFileSync(file);
      assert.equal(original.includes("Use a red button."), enabled);
      manager.appendMessage({ role: "user", content: "Use blue instead of red.", timestamp: 2 });
      const reply = await executeOwnerRuns(
        {
          ctx: owner.context,
          base: run.base,
          owner: run.launch.owner,
          shutdown: new AbortController().signal,
          activeOverseer: () => ({
            enabled: true,
            judge: "overseer-skeptic-fixture/grounded-skeptic",
          }),
          scanCompletions: () => undefined,
          report: () => undefined,
        },
        { action: "continue", id: run.launch.id, prompt: "PROMOTE_IMPLEMENT" },
      );
      const dir = runDirectory(run.base, text(record(reply.details).id));
      const result = await until(
        () => read(path.join(dir, "result.json"), resultSchema),
        "continued run",
      );
      assert.equal(result.status, "completed", result.error);
      assert.deepEqual(fs.readFileSync(file), original);
      assert.match(
        fs.readFileSync(run.skepticLog, "utf8"),
        /Use a red button\..*Use blue instead of red\./u,
      );
    },
  );
}

nodeTest(
  "settlement notes arrive inside one completion and do not repeat after reopen",
  async (t) => {
    const repo = makeGitRepo(t);
    const sessions = path.join(repo, ".git", "owner");
    const manager = SessionManager.create(repo, sessions);
    const run = await launchChild(t, {
      repo,
      prompt: "PROMOTE_IMPLEMENT_WITH_NOTE",
      laneReuse: true,
      owner: manager.getSessionId(),
    });
    assert.equal((await until(run.readRes, "canonical result")).status, "completed");
    const { id, owner, agentDir } = run.launch;
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    const native = await createNativeSessionFixture({
      cwd: repo,
      agentDir,
      sessionManager: manager,
    });
    t.after(native.dispose);
    const first = notifications(native.context, run.base, owner);
    assert.deepEqual(
      first.notices.map((notice) => notice.message.customType),
      ["agent-completion"],
    );
    assert.equal(first.notices[0]?.id, id);
    const content = text(first.notices[0].message.content);
    assert.match(
      content,
      /\[Overseer review notes \(non-blocking\) — overseer-skeptic-fixture\/grounded-skeptic\]/u,
    );
    assert.match(
      content,
      /implemented\.txt: "reasoning=off" — Confirm the default reasoning level\./u,
    );
    assert.doesNotMatch(content, /still running/u);
    native.faux.setResponses([fauxAssistantMessage("Reviewed the final note and completion.")]);
    deliver(native.pi, native.context, first.notices);
    await native.session.waitForIdle();
    assert.equal(
      native.faux.state.callCount,
      1,
      "the final note and completion wake the parent once",
    );
    settle(owner, false);
    const reopened = SessionManager.open(file, sessions, repo);
    const messages = reopened.getEntries().filter((entry) => entry.type === "custom_message");
    assert.deepEqual(
      messages.map((entry) => entry.customType),
      first.notices.map((notice) => notice.message.customType),
    );
    assert.deepEqual(notifications({ sessionManager: reopened }, run.base, owner).notices, []);
  },
);

for (const mode of ["entry", "exit"] as const) {
  nodeTest(
    `an independent native wake during the ${mode} Git snapshot does not own the delegated result`,
    { skip: process.platform === "win32", timeout: 20_000 },
    async (t) => {
      const repo = makeGitRepo(t);
      const git = holdGitSnapshot(repo, mode);
      if (mode === "entry") {
        git.arm();
      }
      const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", judge: "off" });
      await git.wait("git-blocked");
      await git.wait("wake-streaming");
      if (mode === "exit") {
        // The independent turn must settle while Git is still holding publication.
        await git.wait("wake-settled");
        assert.equal(run.readRes(), undefined);
      }
      git.release();
      if (mode === "entry") {
        await git.wait("actor-joined-wake");
      }
      const result = await until(run.readRes, "delegated result", 8_000);
      assert.equal(result.status, "completed", result.error);
      assert.equal(run.readOut(), "DELEGATED_REPLY");
      assert.equal(result.telemetry?.turns, 1);
      const replies = SessionManager.open(run.launch.sessionFile)
        .getBranch()
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant");
      assert.equal(replies.length, 2);
      const expectedReply = replies[mode === "entry" ? 1 : 0];
      assert.ok(expectedReply);
      assert.equal(result.terminalEntryId, expectedReply.id);
      assert.deepEqual(
        result.contributions?.map((entry) => entry.id),
        [`${run.launch.sessionId}:${expectedReply.id}`],
      );
    },
  );
}

nodeTest(
  "a continuation reviews its first edit in a repository selected by a pre-admission wake",
  { skip: process.platform === "win32", timeout: 20_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const git = holdGitSnapshot(repo, "entry");
    fs.writeFileSync(git.marker("wake-cwd"), worktree);
    const run = await launchChild(t, {
      repo,
      prompt: "AUDIT_DELEGATED_RUN",
      judge: "off",
      structuralCheckpoints: true,
    });
    assert.equal((await until(run.readRes, "initial delegated result")).status, "completed");

    const next = successor(run.base, run.launch, "AUDIT_EDIT_AFTER_WAKE");
    assert.ok(next !== undefined);
    git.arm();
    enqueue(run.base, next, { action: "run" });
    await git.wait("git-blocked");
    await git.wait("wake-streaming");
    git.release();
    await git.wait("actor-joined-wake");

    const dir = runDirectory(run.base, next.id);
    const readEsc = () => read(path.join(dir, "escalation.json"), escalationSchema);
    const readRes = () => read(path.join(dir, "result.json"), resultSchema);
    const boundary = await until(() => readEsc() ?? readRes(), "continuation review or result");
    assert.equal(
      fs.readFileSync(path.join(worktree, "first-turn.md"), "utf8"),
      "Delegated edit after wake.\n",
    );
    assert.ok("kind" in boundary, `expected shape_check, received ${JSON.stringify(boundary)}`);
    assert.equal(boundary.kind, "shape_check");
    assert.equal(boundary.reviewedWorktree, fs.realpathSync(worktree));
    assert.deepEqual(boundary.changedFiles, ["first-turn.md"]);
    assert.ok(resolveActiveEscalation(run.base, next, "approved") !== undefined);

    const result = await until(readRes, "continuation result");
    assert.equal(result.status, "completed", result.error);
    assert.deepEqual(result.changedFiles, ["first-turn.md"]);
    assert.equal(result.telemetry?.turns, 2);
  },
);

nodeTest(
  "stop during an explicit checkout snapshot prevents the first model request",
  { skip: process.platform === "win32", timeout: 20_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const git = holdGitSnapshot(repo, "stop");
    git.arm();
    const run = await launchChild(t, {
      repo,
      explicitCwd: true,
      prompt: "AUDIT_EDIT_AFTER_WAKE",
      judge: "off",
    });
    await git.wait("git-blocked");
    stopRun(run.base, run.launch, (message) => assert.fail(message));
    const result = await until(run.readRes, "stopped before the first request");
    assert.equal(result.status, "stopped", result.error);
    assert.equal(fs.existsSync(git.marker("delegated-cwd")), false);
  },
);

nodeTest(
  "a rejected explicit checkout fails before the delegated request reaches the provider",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    fs.writeFileSync(path.join(repo, ".git", "audit-mode"), "entry");
    const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", judge: "off" });
    assert.equal((await until(run.readRes, "initial delegated result")).status, "completed");
    fs.writeFileSync(path.join(repo, ".git", "reject-cwd"), "");
    const next = successor(run.base, run.launch, "AUDIT_EDIT_AFTER_WAKE", { cwd: repo });
    assert.ok(next !== undefined);
    enqueue(run.base, next, { action: "run" });
    const result = await until(
      () => read(path.join(runDirectory(run.base, next.id), "result.json"), resultSchema),
      "rejected checkout",
    );
    assert.equal(result.error, "Checkout unavailable.");
    assert.equal(result.status, "failed");
    assert.equal(fs.existsSync(path.join(repo, ".git", "delegated-cwd")), false);
  },
);

for (const mode of ["preflight", "preflight-settled", "preflight-user", "preflight-queued"]) {
  nodeTest(
    `an explicit cwd reset keeps wake and delegated writes separate (${mode})`,
    { timeout: 30_000 },
    async (t) => {
      const repo = makeGitRepo(t);
      const worktree = makeGitRepo(t);
      fs.writeFileSync(path.join(repo, ".git", "audit-mode"), mode);
      fs.writeFileSync(path.join(repo, ".git", "wake-cwd"), worktree);
      const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", judge: "off" });
      assert.equal((await until(run.readRes, "initial delegated result")).status, "completed");
      const next = successor(run.base, run.launch, "AUDIT_EDIT_AFTER_WAKE", { cwd: repo });
      assert.ok(next !== undefined);
      enqueue(run.base, next, { action: "run" });
      const result = await until(
        () => read(path.join(runDirectory(run.base, next.id), "result.json"), resultSchema),
        "continuation after preflight",
      );
      assert.equal(result.status, "completed", result.error);
      assert.equal(fs.readFileSync(path.join(worktree, "wake.md"), "utf8"), "Wake edit.\n");
      if (mode === "preflight-queued") {
        assert.equal(fs.readFileSync(path.join(worktree, "follow-up.md"), "utf8"), "Wake edit.\n");
      }
      assert.equal(
        fs.readFileSync(path.join(repo, ".git", "delegated-cwd"), "utf8"),
        `<cwd>\n${repo}\n</cwd>`,
      );
      assert.equal(
        fs.readFileSync(path.join(repo, "first-turn.md"), "utf8"),
        "Delegated edit after wake.\n",
      );
    },
  );
}

nodeTest(
  "terminal Git timeout abandons changed-file collection and publishes the successful reply",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const git = holdGitSnapshot(repo, "timeout");
    const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", judge: "off" });
    await git.wait("git-blocked");
    const result = await until(run.readRes, "terminal result despite stalled Git", 5_000);
    assert.equal(result.status, "completed");
    assert.equal(result.changedFiles, undefined);
    assert.equal(run.readOut(), "DELEGATED_REPLY");
    assert.equal(fs.existsSync(git.marker("release-git")), false);
  },
);

nodeTest(
  "readOnly child blocks write tool calls and completes without overseer pauses",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "READ_ONLY_TRY_WRITE",
      readOnly: true,
    });
    const result = await until(run.readRes, "read-only child completion");
    assert.equal(result.status, "completed");
    assert.equal(run.readOut(), "BLOCKED_AS_EXPECTED");
    assert.equal(fs.existsSync(path.join(repo, "src", "blocked.ts")), false);
  },
);

nodeTest(
  "reviews and continues in the selected worktree after a same-batch switch and edits",
  { timeout: 45_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = `${repo}-child`;
    execFileSync("git", ["worktree", "add", "-qb", "topic", worktree], { cwd: repo });
    fs.writeFileSync(path.join(worktree, "preexisting.md"), "Already here on entry\n");
    deferCleanup(t, () => removeTempDir(worktree));
    const run = await launchChild(t, {
      repo,
      worktree,
      prompt: "Implement 60-second timer in src/timer.ts",
      ownerContext: "Owner rule: use a 60-second check interval.",
      structuralCheckpoints: true,
    });

    // 1. Early shape check pause after touching 2 files.
    const shapeEsc = await until(run.readEsc, "early shape_check pause");
    assert.equal(shapeEsc.kind, "shape_check");
    assert.equal(shapeEsc.since, "entry");
    assert.deepEqual(shapeEsc.changedFiles, ["src/extra.ts", "src/timer.ts"]);
    assert.equal(shapeEsc.reviewedWorktree, fs.realpathSync(worktree));
    fs.writeFileSync(path.join(repo, "parent-only.md"), "Unrelated main change\n");
    execFileSync("git", ["add", "parent-only.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "Main advances independently"], { cwd: repo });
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    // 2. Child edits timer.ts again with 5*60_000 -> grounded skeptic flags exact hunk before settle.
    const skepticEsc = await until(() => {
      const e = run.readEsc();
      return e !== undefined && e.id !== shapeEsc.id ? e : undefined;
    }, "grounded skeptic pause before settle");
    assert.equal(skepticEsc.kind, "skeptic");
    assert.equal(skepticEsc.since, "checkpoint");
    const notice = notifications({ sessionManager: run.manager }, run.base, run.launch.owner)
      .notices[0]?.message.content;
    assert.ok(
      typeof notice === "string" &&
        notice.includes(`in ${fs.realpathSync(worktree)}`) &&
        notice.includes(`checkpointId: "${skepticEsc.id}"`),
    );
    assert.doesNotMatch(notice, /parent-only|extra\.ts/u);
    assert.deepEqual(skepticEsc.changedFiles, ["src/timer.ts"]);
    const request = fs.readFileSync(run.skepticLog, "utf8");
    assert.ok(request.includes(fs.realpathSync(worktree)));
    assert.match(request, /src\/extra.ts/u);
    assert.doesNotMatch(request, /parent-only/u);
    const findings = skepticEsc.findings ?? [];
    assert.equal(findings.length, 1);
    const [firstFinding] = findings;
    assert.ok(firstFinding !== undefined);
    assert.equal(firstFinding.file, "src/timer.ts");
    assert.equal(firstFinding.excerpt, "export const INTERVAL_MS = 5 * 60_000;");
    assert.ok(
      fs
        .readFileSync(run.skepticLog, "utf8")
        .includes("Owner rule: use a 60-second check interval."),
    );

    const admissions = resolveOrderedSteers(t, run, skepticEsc.id);

    // 4. Final diff check sees the clean 60_000 fix -> parent approves without prompt -> settles cleanly!
    const finalEsc = await until(() => {
      const e = run.readEsc();
      return e !== undefined && e.id !== skepticEsc.id ? e : undefined;
    }, "final_diff pause after steer");
    assert.equal(finalEsc.kind, "final_diff");
    const corrected = fs.readFileSync(run.skepticLog, "utf8").split("\n").at(-1) ?? "";
    assertOrderedSteers(run);
    assert.deepEqual(corrected.match(steerMarkers), expectedSteers);
    for (const id of admissions) {
      assert.equal(
        read(path.join(run.dir, "admissions", `${id}.json`), admissionSchema)?.state,
        "accepted",
      );
    }
    assert.match(corrected, /#2 skeptic steered/u);
    assert.match(
      corrected,
      /Prior reviewer findings in this run.*steered \[intent_drift\] src\/timer\.ts/u,
    );
    assert.match(corrected, /Checkpoint #2 correction: FIX_INTERVAL_TO_60S/u);
    assert.ok(finalEsc.diffExcerpt.includes("INTERVAL_MS = 60_000"));
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    const result = await until(run.readRes, "final settled result");
    assert.equal(result.status, "completed");
    assert.equal(run.readOut(), "FIXED_AFTER_FINAL_STEER");
    assert.deepEqual(result.changedFiles, ["src/extra.ts", "src/timer.ts"]);
    assert.match(fs.readFileSync(path.join(worktree, "src", "timer.ts"), "utf8"), /60_000/u);

    const next = successor(run.base, run.launch, "CONTINUE_IN_WORKTREE");
    assert.ok(next !== undefined);
    assert.equal(next.cwd, repo);
    enqueue(run.base, next, { action: "run" });
    const dir = runDirectory(run.base, next.id);
    const esc = await until(
      () => read(path.join(dir, "escalation.json"), escalationSchema),
      "successor review",
    );
    assert.equal(esc.reviewedWorktree, fs.realpathSync(worktree));
    assert.deepEqual(esc.changedFiles, ["successor.md"]);
    resolveActiveEscalation(run.base, next, "approved");
    const continued = await until(
      () => read(path.join(dir, "result.json"), resultSchema),
      "successor result",
    );
    assert.deepEqual(continued.changedFiles, ["successor.md"]);

    // A main can fork the completed child journal, including both runs and live guidance.
    const fork = SessionManager.forkFrom(next.sessionFile, repo, path.join(repo, ".git", "fork"));
    assert.equal(captureOwnerBranchContext(fork), undefined);
    const main = await createNativeSessionFixture({
      cwd: repo,
      agentDir: path.join(repo, ".git"),
      sessionManager: fork,
    });
    t.after(main.dispose);
    main.faux.setResponses([fauxAssistantMessage("Reviewed the timer.")]);
    const ownerRequest = "Explain the timer change.";
    await main.session.prompt(ownerRequest);
    const reopened = SessionManager.open(text(fork.getSessionFile()));
    assert.deepEqual(captureOwnerBranchContext(reopened)?.ownerTexts, [ownerRequest]);
  },
);

nodeTest(
  "reviews edits before a same-turn switch to another repository",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      worktree,
      prompt: "SAME_TURN_REPOSITORY_SWITCH",
      judge: "off",
      structuralCheckpoints: true,
    });

    const boundary = await until(() => run.readEsc() ?? run.readRes(), "first review or result");
    assert.ok(fs.existsSync(path.join(repo, "same-turn.md")));
    assert.ok(
      "kind" in boundary,
      `expected shape_check in the edited repo, received ${JSON.stringify(boundary)}`,
    );
    assert.equal(boundary.kind, "shape_check");
    assert.equal(boundary.reviewedWorktree, fs.realpathSync(repo));
    assert.deepEqual(boundary.changedFiles, ["same-turn.md"]);
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    const result = await until(run.readRes, "result after reviewing the first repo");
    assert.equal(result.status, "completed");
    assert.deepEqual(result.changedFiles, ["same-turn.md"]);
  },
);

nodeTest(
  "reviews both repositories before settling after a later switch",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      worktree,
      prompt: "VERIFY_IN_OTHER_REPOSITORY",
      structuralCheckpoints: true,
    });
    const shape = await until(run.readEsc, "shape check in the first repo");
    assert.equal(shape.kind, "shape_check");
    assert.equal(shape.reviewedWorktree, fs.realpathSync(repo));
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    const skeptic = await until(() => {
      const check = run.readEsc();
      return check?.id !== shape.id ? check : undefined;
    }, "next checkpoint");
    assert.equal(skeptic.kind, "skeptic", JSON.stringify(skeptic));
    assert.equal(skeptic.reviewedWorktree, fs.realpathSync(repo));
    assert.deepEqual(skeptic.changedFiles, ["src/timer.ts"]);
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    const finalDiff = await until(() => {
      const check = run.readEsc();
      return check?.id !== skeptic.id ? check : undefined;
    }, "final diff in the second repo");
    assert.equal(finalDiff.kind, "final_diff");
    assert.equal(finalDiff.reviewedWorktree, fs.realpathSync(worktree));
    assert.deepEqual(finalDiff.changedFiles, ["second.md"]);
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved") !== undefined);

    const result = await until(run.readRes, "result after reviewing both repositories");
    assert.equal(result.status, "completed");
    assert.deepEqual(result.changedFiles?.toSorted(), ["first.md", "second.md", "src/timer.ts"]);
  },
);

nodeTest(
  "tool-error loop pauses after 3 consecutive error turns and resumes on steer",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "TOOL_ERROR_LOOP",
      judge: "off",
    });

    const errEsc = await until(run.readEsc, "tool_errors pause");
    assert.equal(errEsc.kind, "tool_errors");
    assert.equal(errEsc.toolErrorTurns?.length, 3);

    // An unfenced steer queued while paused stays pending until the checkpoint is resolved.
    const steer = { id: randomUUID(), prompt: "Stop running failing bash commands and reply." };
    enqueue(run.base, run.launch, { action: "steer", prompt: steer.prompt, id: steer.id });
    const commandFile = path.join(
      runDirectory(run.base, run.launch.id),
      "commands",
      `${steer.id}.json`,
    );
    assert.equal(run.readEsc()?.id, errEsc.id);
    assert.equal(fs.existsSync(commandFile), true);
    assert.equal(run.readRes(), undefined);

    assert.ok(
      resolveActiveEscalation(run.base, run.launch, "approved", undefined, errEsc.id) !== undefined,
    );

    const result = await until(run.readRes, "completion after error steer");
    assert.equal(result.status, "completed");
    assert.equal(run.readOut(), "RECOVERED_AFTER_ERROR_STEER");
  },
);

nodeTest(
  "promotes a hot resident readOnly/low child to writable/high and cleanly replaces the actor on cwd change",
  { timeout: 45_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "PROMOTE_RECON",
      model: "native-overseer-reasoning",
      thinking: "low",
      readOnly: true,
      judge: "off",
      laneReuse: true,
    });

    const firstResult = await until(run.readRes, "initial readOnly recon completion");
    assert.equal(firstResult.status, "completed", firstResult.error);
    assert.equal(run.readOut(), "LANE_RESULT:BLOCKED:REASONING=low");
    assert.equal(fs.existsSync(path.join(repo, "recon-attempt.txt")), false);

    const firstActor = actor(run.base, run.launch);
    assert.ok(firstActor !== undefined && alive(firstActor), "expected hot resident actor");

    // 1. Promote same hot resident child in-place: readOnly: false + thinking: "high".
    const ownerCtx = {
      base: run.base,
      owner: run.launch.owner,
      shutdown: new AbortController().signal,
      executionCwd: () => repo,
      activeOverseer: () => ({ enabled: true as const, judge: "off" }),
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    const promotedReply = await executeOwnerRuns(ownerCtx, {
      action: "continue",
      id: run.launch.id,
      prompt: "PROMOTE_IMPLEMENT",
      readOnly: false,
      thinking: "high",
    });
    const promotedId = text(record(promotedReply.details).id);
    const promotedDir = runDirectory(run.base, promotedId);
    const promotedResult = await until(
      () => read(path.join(promotedDir, "result.json"), resultSchema),
      "promoted implementation completion",
    );
    assert.equal(promotedResult.status, "completed", promotedResult.error);
    assert.equal(
      fs.readFileSync(path.join(promotedDir, "output.txt"), "utf8"),
      "LANE_RESULT:WRITTEN:REASONING=high",
    );
    assert.equal(fs.readFileSync(path.join(repo, "implemented.txt"), "utf8"), "reasoning=high\n");
    assert.equal(actor(run.base, run.launch)?.token, firstActor.token, "same hot actor reused");

    // 2. Continue the still-hot resident child into a NEW worktree cwd: old actor must exit BEFORE new run starts.
    const movedReply = await executeOwnerRuns(ownerCtx, {
      action: "continue",
      id: promotedId,
      prompt: "PROMOTE_NEW_CWD",
      cwd: worktree,
    });
    const movedId = text(record(movedReply.details).id);
    const movedDir = runDirectory(run.base, movedId);
    const movedResult = await until(
      () => read(path.join(movedDir, "result.json"), resultSchema),
      "cwd-changed continuation completion",
    );
    assert.equal(movedResult.status, "completed", movedResult.error);
    assert.equal(
      fs.readFileSync(path.join(movedDir, "output.txt"), "utf8"),
      "LANE_RESULT:WRITTEN:REASONING=high",
    );
    assert.equal(
      fs.readFileSync(path.join(worktree, "moved-worktree.txt"), "utf8"),
      "reasoning=high\n",
    );
    assert.equal(fs.existsSync(path.join(repo, "moved-worktree.txt")), false);
    assert.notEqual(
      actor(run.base, run.launch)?.token,
      firstActor.token,
      "new actor spawned in target cwd",
    );
  },
);

nodeTest(
  "runner gracefully stops without admitting or failing a mismatched-cwd run command so a fresh actor admits it",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "PROMOTE_RECON",
      model: "native-overseer-reasoning",
      thinking: "low",
      readOnly: true,
      judge: "off",
      laneReuse: true,
    });
    assert.equal((await until(run.readRes, "initial completion")).status, "completed");
    const oldActor = actor(run.base, run.launch);
    assert.ok(oldActor !== undefined && alive(oldActor), "expected live old-cwd actor");

    // Directly enqueue a mismatched-cwd successor WITHOUT calling requestStop first.
    const next = successor(run.base, run.launch, "PROMOTE_NEW_CWD", {
      cwd: worktree,
      readOnly: false,
      thinking: "medium",
    });
    assert.ok(next !== undefined);
    enqueue(run.base, next, { action: "run" });

    // Old-cwd actor must stop itself cleanly without writing an admission receipt or failing next.
    await until(() => (!alive(oldActor) ? true : undefined), "old-cwd actor graceful exit", 10_000);
    assert.equal(
      fs.existsSync(
        path.join(runDirectory(run.base, run.launch.rootId), "admissions", `${next.id}.json`),
      ),
      false,
    );
    assert.equal(fs.existsSync(path.join(runDirectory(run.base, next.id), "result.json")), false);

    // Spawning the replacement actor in worktree admits and completes next cleanly.
    await ensureActor(run.base, next);
    const nextDir = runDirectory(run.base, next.id);
    const nextResult = await until(
      () => read(path.join(nextDir, "result.json"), resultSchema),
      "replacement actor completion",
    );
    assert.equal(nextResult.status, "completed", nextResult.error);
    assert.equal(
      fs.readFileSync(path.join(worktree, "moved-worktree.txt"), "utf8"),
      "reasoning=medium\n",
    );
    assert.equal(fs.existsSync(path.join(repo, "moved-worktree.txt")), false);
  },
);

nodeTest(
  "a losing concurrent continue with cwd change cannot stop the winner's live run",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const worktree = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "PROMOTE_RECON",
      model: "native-overseer-reasoning",
      thinking: "low",
      readOnly: true,
      judge: "off",
      laneReuse: true,
    });
    assert.equal((await until(run.readRes, "initial completion")).status, "completed");

    const ownerCtx = {
      base: run.base,
      owner: run.launch.owner,
      shutdown: new AbortController().signal,
      executionCwd: () => repo,
      activeOverseer: () => ({ enabled: true as const, judge: "off" }),
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    const [first, second] = await Promise.all([
      executeOwnerRuns(ownerCtx, {
        action: "continue",
        id: run.launch.id,
        prompt: "PROMOTE_NEW_CWD",
        cwd: worktree,
        readOnly: false,
      }),
      executeOwnerRuns(ownerCtx, {
        action: "continue",
        id: run.launch.id,
        prompt: "PROMOTE_NEW_CWD",
        cwd: worktree,
        readOnly: false,
      }),
    ]);
    const receipts = [
      text(record(first.details).receipt),
      text(record(second.details).receipt),
    ].toSorted((a, b) => a.localeCompare(b));
    assert.deepEqual(receipts, ["continuation", "existing-successor"]);

    const winnerId = text(
      (record(first.details).receipt === "continuation"
        ? record(first.details)
        : record(second.details)
      ).id,
    );
    const winnerDir = runDirectory(run.base, winnerId);
    const winnerResult = await until(
      () => read(path.join(winnerDir, "result.json"), resultSchema),
      "winner completion",
    );
    assert.equal(winnerResult.status, "completed", winnerResult.error);
    assert.equal(fs.existsSync(path.join(worktree, "moved-worktree.txt")), true);
    assert.equal(fs.existsSync(path.join(repo, "moved-worktree.txt")), false);
  },
);

nodeTest(
  "idle wakes retain the latest continuation's readOnly state in both directions without reverting to initial launch",
  { timeout: 45_000 },
  async (t) => {
    for (const scenario of [
      { initialReadOnly: false, continuedReadOnly: true, expectedIdle: "BLOCKED" },
      { initialReadOnly: true, continuedReadOnly: false, expectedIdle: "WRITTEN" },
    ] as const) {
      const repo = makeGitRepo(t);
      const run = await launchChild(t, {
        repo,
        prompt: "PROMOTE_RECON",
        model: "native-overseer-reasoning",
        thinking: "low",
        readOnly: scenario.initialReadOnly,
        judge: "off",
        laneReuse: true,
      });
      assert.equal((await until(run.readRes, "initial completion")).status, "completed");

      const ownerCtx = {
        base: run.base,
        owner: run.launch.owner,
        shutdown: new AbortController().signal,
        executionCwd: () => repo,
        activeOverseer: () => ({ enabled: true as const, judge: "off" }),
        scanCompletions: () => undefined,
        report: () => undefined,
      };
      const continued = await executeOwnerRuns(ownerCtx, {
        action: "continue",
        id: run.launch.id,
        prompt: "LANE_IDLE_PREP",
        readOnly: scenario.continuedReadOnly,
      });
      const continuedId = text(record(continued.details).id);
      const continuedDir = runDirectory(run.base, continuedId);
      const continuedResult = await until(
        () => read(path.join(continuedDir, "result.json"), resultSchema),
        "continuation completion",
      );
      assert.equal(continuedResult.status, "completed", continuedResult.error);

      // Now that the actor is idle after the continuation settled, trigger an idle wake that attempts write.
      const triggerFile = path.join(repo, ".git", "trigger-idle-wake");
      const resultFile = path.join(repo, ".git", "idle-wake-result");
      fs.writeFileSync(triggerFile, "");
      const verdict = await until(
        () => (fs.existsSync(resultFile) ? fs.readFileSync(resultFile, "utf8") : undefined),
        "idle wake write verdict",
      );
      assert.equal(verdict, scenario.expectedIdle);
      assert.equal(
        fs.existsSync(path.join(repo, "idle-wake.txt")),
        scenario.expectedIdle === "WRITTEN",
      );
    }
  },
);

nodeTest(
  "hot readOnly: true -> readOnly: false promotion initializes overseer baseline and audits promoted edits with live skeptic",
  { timeout: 30_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const run = await launchChild(t, {
      repo,
      prompt: "PROMOTE_RECON",
      model: "native-overseer-reasoning",
      thinking: "low",
      readOnly: true,
      ownerContext: "Owner rule: use a 60-second check interval.",
      laneReuse: true,
    });
    const firstResult = await until(run.readRes, "initial readOnly completion");
    assert.equal(firstResult.status, "completed", firstResult.error);
    assert.equal(run.readOut(), "LANE_RESULT:BLOCKED:REASONING=low");
    assert.equal(fs.existsSync(run.skepticLog), false);

    const ownerCtx = {
      base: run.base,
      owner: run.launch.owner,
      shutdown: new AbortController().signal,
      executionCwd: () => repo,
      activeOverseer: () => ({
        enabled: true as const,
        judge: "overseer-skeptic-fixture/grounded-skeptic",
      }),
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    const promoted = await executeOwnerRuns(ownerCtx, {
      action: "continue",
      id: run.launch.id,
      prompt: "PROMOTE_SKEPTIC_WRITE",
      readOnly: false,
      thinking: "high",
    });
    const promotedId = text(record(promoted.details).id);
    const promotedDir = runDirectory(run.base, promotedId);
    const esc = await until(
      () => read(path.join(promotedDir, "escalation.json"), escalationSchema),
      "skeptic pause on promoted edit",
    );
    assert.equal(esc.kind, "skeptic");
    const [firstFinding] = esc.findings ?? [];
    assert.ok(firstFinding !== undefined);
    assert.equal(firstFinding.file, "src/timer.ts");
    assert.equal(firstFinding.excerpt, "export const INTERVAL_MS = 5 * 60_000;");

    const promotedLaunch = read(path.join(promotedDir, "launch.json"), launchSchema);
    assert.ok(promotedLaunch !== undefined);
    assert.ok(resolveActiveEscalation(run.base, promotedLaunch, "approved") !== undefined);
    const promotedResult = await until(
      () => read(path.join(promotedDir, "result.json"), resultSchema),
      "promoted completion after skeptic approval",
    );
    assert.equal(promotedResult.status, "completed", promotedResult.error);
  },
);
