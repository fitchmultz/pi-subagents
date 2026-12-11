import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import {
  escalationSchema,
  resultSchema,
  type Escalation,
  type Launch,
  type Result,
} from "../../src/agent/contracts.ts";
import { resolveActiveEscalation } from "../../src/agent/overseer-pause.ts";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { ensureActor, ownIdentity } from "../../src/agent/process.ts";
import { stopRun } from "../../src/agent/shutdown.ts";
import {
  enqueue,
  ownerDirectory,
  read,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { nativeSdkRoot } from "../support/native-sdk.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE_ENTRY = path.join(REPO_ROOT, "test/fixtures/overseer-steer-provider.ts");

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

function holdGitSnapshot(repo: string, mode: "entry" | "exit" | "timeout") {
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
    readonly worktree?: string;
    readonly prompt: string;
    readonly readOnly?: boolean;
    readonly judge?: string;
    readonly ownerContext?: string;
  },
) {
  const owner = "owner-int";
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
    }),
  );

  const prevRepo = process.env.OVERSEER_TEST_REPO;
  const prevLog = process.env.OVERSEER_TEST_SKEPTIC_LOG;
  process.env.OVERSEER_TEST_REPO = options.worktree ?? options.repo;
  process.env.OVERSEER_TEST_SKEPTIC_LOG = skepticLog;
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
    owner: "owner-int",
    cwd: options.repo,
    agentDir,
    sdk: nativeSdkRoot(),
    entry: path.join(REPO_ROOT, "src/agent/index.ts"),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: options.prompt,
    context: "fresh",
    provider: "overseer-fixture",
    model: "native-overseer",
    thinking: "off",
    trusted: true,
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.ownerContext !== undefined ? { ownerContext: options.ownerContext } : {}),
    overseer: {
      enabled: true,
      judge: options.judge ?? "overseer-skeptic-fixture/grounded-skeptic",
    },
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
      const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", readOnly: true });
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
    const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", judge: "off" });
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
  "terminal Git timeout abandons changed-file collection and publishes the successful reply",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const repo = makeGitRepo(t);
    const git = holdGitSnapshot(repo, "timeout");
    const run = await launchChild(t, { repo, prompt: "AUDIT_DELEGATED_RUN", readOnly: true });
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
      typeof notice === "string" && notice.includes(`paused in ${fs.realpathSync(worktree)}.`),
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

    // 3. Parent steers with correction -> child updates timer.ts to 60_000 before settling.
    const steer = { id: randomUUID(), prompt: "FIX_INTERVAL_TO_60S" };
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved", steer) !== undefined);
    enqueue(run.base, run.launch, { action: "steer", prompt: steer.prompt, id: steer.id });

    // 4. Final diff check sees the clean 60_000 fix -> parent approves without prompt -> settles cleanly!
    const finalEsc = await until(() => {
      const e = run.readEsc();
      return e !== undefined && e.id !== skepticEsc.id ? e : undefined;
    }, "final_diff pause after steer");
    assert.equal(finalEsc.kind, "final_diff");
    const corrected = fs.readFileSync(run.skepticLog, "utf8").split("\n").at(-1) ?? "";
    assert.match(corrected, /#2 skeptic steered/u);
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
    const run = await launchChild(t, { repo, worktree, prompt: "VERIFY_IN_OTHER_REPOSITORY" });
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

    const steer = { id: randomUUID(), prompt: "Stop running failing bash commands and reply." };
    assert.ok(resolveActiveEscalation(run.base, run.launch, "approved", steer) !== undefined);
    enqueue(run.base, run.launch, { action: "steer", prompt: steer.prompt, id: steer.id });

    const result = await until(run.readRes, "completion after error steer");
    assert.equal(result.status, "completed");
    assert.equal(run.readOut(), "RECOVERED_AFTER_ERROR_STEER");
  },
);
