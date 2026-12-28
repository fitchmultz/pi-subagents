import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type Socket } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import timers, { setImmediate as nextTurn } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  createEditTool,
  SessionManager as NativeSessionManager,
  type TurnEndEvent,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { BackgroundWait, backgroundCommands, reporting } from "../../src/agent/background-work.ts";
import { prepareChildServices } from "../../src/agent/child-runtime.ts";
import { hasStartupWait, loadSDK, packageRoot } from "../../src/agent/host.ts";
import {
  escalationResolutionSchema,
  escalationSchema,
  type Escalation,
  type Launch,
} from "../../src/agent/contracts.ts";
import { deliver, notifications, settle as settleNotices } from "../../src/agent/notifications.ts";
import {
  captureSnapshot,
  diffSnapshots,
  stillClean,
  UNREADABLE_DIFF_MARKER,
} from "../../src/agent/overseer-diff.ts";
import {
  CheckoutWrites,
  EditPublisher,
  ParentEdits,
  siblingEdits,
  type MutationStart,
  unverifiedMutation,
} from "../../src/agent/overseer-mutations.ts";
import {
  checkpointEvidenceLines,
  checkpointKindLabel,
  inspectJudgeCheckpoints,
  judgeUnavailable,
  readJudgeCheckpoints,
} from "../../src/agent/overseer-evidence.ts";
import {
  EscalationPause,
  queueCorrections as queueCheckpointCorrections,
  readEscalation,
  resolveActiveEscalation,
  type SteerCommand,
} from "../../src/agent/overseer-pause.ts";
import {
  evaluateLiveSkeptic,
  resolveCandidates,
  ReviewerMemory,
  validateGroundedFindings,
  type SkepticModelRegistry,
} from "../../src/agent/overseer-skeptic.ts";
import { onJobCompletion } from "../../src/agent/overseer-edit-hooks.ts";
import {
  OverseerSentinel,
  readFinalNotes,
  readOverseerNotes,
} from "../../src/agent/overseer-sentinel.ts";
import {
  ReviewWorktrees,
  shouldRunSkeptic,
  shouldSkipFinalPause,
  skepticEvidence,
} from "../../src/agent/overseer-worktree.ts";
import {
  activeOverseer,
  captureOwnerContext,
  OVERSEER_STATE_FILE,
  OverseerController,
  splitModelSpec,
  writeLiveOverseer,
  writeLiveOverseerContext,
  readLiveOverseerContext,
} from "../../src/agent/overseer.ts";
import { watcherCommand, watcherVerdict } from "../../src/agent/overseer-watcher-evidence.ts";
import { enqueue, read, runDirectory, write } from "../../src/agent/storage.ts";
import { json, readJson, record, records } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { killIfPresent } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { streamMalformedAnthropicVerdict } from "../support/overseer-verdict.ts";
import { readChildProcessStatus } from "../../src/shared/post-exit-stdio-guard.ts";
import { hasErrorCode, isRecord } from "../../src/shared/unknown.ts";

function initGitRepo(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

nodeIt(
  "a capped Git patch preserves filenames and stats; filenames-only mode skips the patch",
  async (t) => {
    const repo = initGitRepo(t);
    const fixture = await startSentinel(t, repo);
    const signal = new AbortController().signal;
    const before = await captureSnapshot(repo, [], signal);
    const file = path.join(repo, "large.txt");
    const line = `${"a".repeat(1023)}\n`;
    const block = line.repeat(1024);
    for (let index = 0; index < 65; index += 1) {
      fs.appendFileSync(file, block);
    }
    const after = await captureSnapshot(repo, [], signal);
    const delta = await diffSnapshots(repo, before, after, { excerptLimit: 3_000, signal });
    assert.deepEqual(delta.files, ["large.txt"]);
    assert.equal(delta.stat, "66560\t0\tlarge.txt");
    assert.equal(delta.lineCount, 66_560);
    assert.match(delta.diff, /patch truncated.*64 MiB/);
    assert.match(delta.diffCommand ?? "", /diff --no-ext-diff/u);
    assert.match(delta.diffCommand ?? "", /--no-textconv/u);
    assert.equal(delta.unreadable, true);

    const spawn = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    try {
      const names = await diffSnapshots(repo, before, after, { excerptLimit: 0, signal });
      assert.deepEqual(names.files, ["large.txt"]);
      assert.equal(names.diff, "");
      assert.deepEqual(
        spawn.mock.calls.map(({ arguments: [, args] }) => args.includes("--name-only")),
        [true],
      );
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
    const pending = Promise.resolve(fixture.beforeSettle(settleEvent, fixture.context));
    await waitFor(() => fs.existsSync(fixture.escFile), "capped patch warning", 10_000);
    const esc = await waitForEscalation(fixture.escFile);
    assert.equal(esc.kind, "final_diff");
    assert.match(esc.summary, /64 MiB/u);
    assert.deepEqual(esc.changedFiles, ["large.txt"]);
    assert.equal(esc.stat, delta.stat);
    assert.deepEqual(readJudgeCheckpoints(fixture.base, fixture.launch.id), []);
    resolveActiveEscalation(fixture.base, fixture.launch, "approved");
    await pending;

    // The focus is now a single short addition, but the intended patch is still capped.
    fs.writeFileSync(path.join(repo, "tiny.txt"), "one line\n");
    const followUp = Promise.resolve(fixture.beforeSettle(settleEvent, fixture.context));
    await waitFor(
      () => fs.existsSync(fixture.escFile),
      "full patch warning after approval",
      10_000,
    );
    const full = await waitForEscalation(fixture.escFile);
    resolveActiveEscalation(fixture.base, fixture.launch, "approved");
    await followUp;
    assert.equal(full.kind, "final_diff");
    assert.match(full.summary, /64 MiB/u);
    assert.equal(full.since, "entry");
    assert.deepEqual(full.changedFiles, ["large.txt", "tiny.txt"]);
    assert.equal(full.stat, "66560\t0\tlarge.txt\n1\t0\ttiny.txt");
    assert.match(full.diffExcerpt, /patch truncated.*64 MiB/u);
    assert.ok(before.tree !== undefined);
    const latest = await captureSnapshot(repo, [], signal);
    assert.ok(latest.tree !== undefined);
    assert.equal(full.diffCommand?.endsWith(` ${before.tree} ${latest.tree}`), true);
    assert.deepEqual(readJudgeCheckpoints(fixture.base, fixture.launch.id), []);
  },
);

nodeIt("watcher evidence accepts absolute launch paths and unbound failure verdicts", () => {
  assert.equal(watcherCommand("/usr/local/bin/watch-pr 7 --sha HEAD"), true);
  assert.equal(watcherCommand("/opt/tools/watch-run https://github.com/a/b/actions/runs/1"), true);
  assert.equal(watcherCommand("echo watch-pr 7"), false);
  for (const status of ["BLOCKED", "UNKNOWN", "TIMEOUT", "FAILED", "CANCELLED"]) {
    const verdict = `${status}: detail\nrun: https://github.com/a/b/actions/runs/1\nworkflow: CI (completed/failure)\n`;
    assert.match(watcherVerdict(verdict) ?? "", new RegExp(`^${status}`, "u"), status);
    assert.match(
      watcherVerdict(`${verdict}checks on deadbeef: 0 passed, 1 failed\n`) ?? "",
      /checks on deadbeef/u,
      status,
    );
  }
  assert.match(
    watcherVerdict("BLOCKED: detail\npr: https://github.com/a/b/pull/7\n") ?? "",
    /^BLOCKED/u,
  );
  assert.equal(watcherVerdict("READY\npr: https://github.com/a/b/pull/7\n"), undefined);
  assert.equal(watcherVerdict("PASSED\nrun: https://github.com/a/b/actions/runs/1\n"), undefined);
});

function makeModel(provider: string, id: string, reasoning = true): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: "http://127.0.0.1",
    reasoning,
    input: ["text"],
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

function fakeAssistant(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: Date.now(),
  };
}

function makeLaunch(base: string, cwd: string, overrides: Partial<Launch> = {}): Launch {
  const id = overrides.id ?? "run-1";
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true });
  return {
    version: 1,
    id,
    rootId: id,
    owner: "owner-1",
    cwd,
    agentDir: path.join(base, "agent-dir"),
    sdk: "/tmp/sdk",
    entry: "/tmp/entry.js",
    sessionFile: path.join(dir, "session.jsonl"),
    sessionId: "sess-1",
    prompt: "Fix recovery checkpoint fallback",
    context: "fresh",
    provider: "google",
    model: "gemini-4-neon",
    thinking: "low",
    trusted: true,
    overseer: { enabled: true, judge: "auto" },
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeStreamRegistry(
  models: readonly Model<Api>[],
  responder: (
    model: Model<Api>,
    userPrompt: string,
    signal?: AbortSignal,
  ) => Promise<AssistantMessage>,
): SkepticModelRegistry {
  return {
    getAvailable: () => models,
    find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
    streamSimple: (model, context, options) => {
      const text = context.messages
        .map(({ content }) => (typeof content === "string" ? content : ""))
        .join("\n\n");
      const promise = responder(model, text, options?.signal);
      return { result: () => promise };
    },
  };
}

nodeDescribe("overseer-diff", () => {
  nodeIt("omits atomic staging trees and summarizes only known generated assets", async (t) => {
    const repo = initGitRepo(t);
    const { context, beforeSettle } = await startSentinel(t, repo);
    const prompts = captureReviewPrompts(context);
    for (const dir of [repo, path.join(repo, "src")]) {
      fs.writeFileSync(path.join(dir, ".pi-apply-edits-123.tmp"), "staging file\n");
      const nested = path.join(dir, ".pi-apply-edits-write.tmpdir", "nested");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "app.ts"), "staging content\n");
    }
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 0);
    const assets = [
      "package-lock.json",
      "src/Cargo.lock",
      "src/large.obj",
      "app.min.js",
      "app.js.map",
    ];
    for (const asset of assets) {
      fs.writeFileSync(path.join(repo, asset), "generated bytes\nsecond line\n");
    }
    for (const file of ["src/model.obj.ts", "src/map.ts", "test.tmp"]) {
      fs.writeFileSync(path.join(repo, file), `real change in ${file}\n`);
    }
    await beforeSettle(settleEvent, context);
    const prompt = prompts[0] ?? "";
    const changed = prompt.split("## Changed files\n")[1]?.split("\n")[0] ?? "";
    const summary = prompt.split("## Summarized generated/asset files (stat only)")[1] ?? "";
    for (const asset of assets) {
      assert.ok(changed.includes(asset));
      assert.ok(summary.includes(`${asset} +2/-0`));
    }
    assert.doesNotMatch(prompt, /pi-apply-edits|staging content|generated bytes/u);
    assert.match(prompt, /\+real change in src\/model.obj.ts/u);
    assert.match(prompt, /\+real change in src\/map.ts/u);
    assert.match(prompt, /\+real change in test.tmp/u);
  });
  nodeIt("uses eight lines of context through 500 changed lines, three above", async (t) => {
    const repo = initGitRepo(t);
    const { signal } = new AbortController();
    const file = path.join(repo, "src/app.ts");
    const guard = `if (ready) {\n${"  // context\n".repeat(7)}`;
    fs.writeFileSync(file, `${guard}  before();\n}\n`);
    const entry = await captureSnapshot(repo, [], signal);
    fs.writeFileSync(file, `${guard}  after();\n}\n`);
    for (const lines of [498, 499]) {
      fs.writeFileSync(path.join(repo, "filler"), "filler\n".repeat(lines));
      const next = await captureSnapshot(repo, [], signal);
      const delta = await diffSnapshots(repo, entry, next, { signal, excerptLimit: 1 });
      assert.equal(delta.lineCount, lines + 2);
      assert.equal(delta.diff.includes("\n if (ready)"), lines === 498);
      assert.ok(delta.diffCommand?.includes(lines === 498 ? "-U8" : "-U3") === true);
    }
  });
  nodeIt(
    "starts metadata queries in parallel before selecting patch context, skipping patches on small ordinary turns",
    async (t) => {
      const repo = initGitRepo(t);
      const fixture = await startSentinel(t, repo);
      const signal = new AbortController().signal;
      const before = await captureSnapshot(repo, [], signal);
      fs.writeFileSync(path.join(repo, "tiny.txt"), "small edit\n");
      const after = await captureSnapshot(repo, [], signal);
      const spawn = t.mock.method(childProcess, "spawn");
      syncBuiltinESMExports();
      try {
        const pending = diffSnapshots(repo, before, after, { signal, excerptLimit: 3000 });
        await Promise.resolve();
        const started = spawn.mock.calls.length;
        const delta = await pending;
        assert.match(delta.diff, /small edit/u);
        assert.equal(started, 2);
        await fixture.toolResult(toolReceipt("write", { path: "tiny.txt" }), fixture.context);
        spawn.mock.resetCalls();
        await fixture.turnEnd(makeTurnEvent("write"), fixture.context);
        const queries = spawn.mock.calls.flatMap(({ arguments: [, args] }) =>
          args.includes("--no-ext-diff") ? [args] : [],
        );
        assert.equal(queries.length, 2);
        assert.ok(queries.some((args) => args.includes("--raw") && args.includes("--no-abbrev")));
        assert.ok(queries.some((args) => args.includes("--numstat")));
        assert.deepEqual(readJudgeCheckpoints(fixture.base, fixture.launch.id), []);
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );
  nodeIt("keeps departed edits across read-only turns before the first review", async (t) => {
    const first = initGitRepo(t);
    const next = initGitRepo(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(first);
    fs.writeFileSync(path.join(first, "before.txt"), "pending\n");
    await trees.select(next);
    assert.deepEqual(await trees.reviewTurn(undefined), []);
    assert.deepEqual((await trees.reviewActive(next)).focus.files, []);
    fs.writeFileSync(path.join(next, "after.txt"), "current\n");
    const reviews = await trees.reviewTurn(next);
    assert.deepEqual(
      reviews.map((r) => r.focus.files),
      [["after.txt"], ["before.txt"]],
    );
    assert.equal((await trees.reviewTurn(next)).length, 1);
  });

  nodeIt("grounds Unicode and quoted filenames regardless of local diff settings", async (t) => {
    const repo = initGitRepo(t);
    const { signal } = new AbortController();
    const before = await captureSnapshot(repo, [], signal);
    const file = "src/東京 space.ts";
    fs.writeFileSync(path.join(repo, file), "export const unique = true;\n");
    const after = await captureSnapshot(repo, [], signal);
    for (const key of ["diff.noprefix", "diff.mnemonicPrefix", "core.quotePath"]) {
      execFileSync("git", ["config", key, "true"], { cwd: repo });
    }
    execFileSync("git", ["config", "diff.external", "false"], { cwd: repo });
    const delta = await diffSnapshots(repo, before, after, { excerptLimit: 3000, signal });
    assert.deepEqual(delta.files, [file]);
    assert.match(delta.diff, /^diff --git a\/src\/東京 space.ts b\/src\/東京 space.ts/mu);
    assert.match(delta.stat, /東京 space.ts/u);
    const checked = validateGroundedFindings(
      {
        action: "flag",
        findings: [finding(file, "export const unique = true;")],
      },
      delta.files,
      delta.diff,
    );
    assert.ok(checked.ok);
    assert.equal(checked.blocking.length, 1);
  });
  nodeIt(
    "tracks tracked and untracked changes across a single watermark without mutating git index",
    async (t) => {
      const repo = initGitRepo(t);
      const { signal } = new AbortController();
      const before = await captureSnapshot(repo, [], signal);
      assert.equal(before.isGit, true);
      assert.ok(before.tree !== undefined);

      fs.writeFileSync(
        path.join(repo, "src", "app.ts"),
        "export const a = 2;\nexport const b = 3;\n",
      );
      fs.writeFileSync(path.join(repo, "src", "extra.ts"), "export const extra = true;\n");

      const after = await captureSnapshot(repo, [], signal);
      assert.ok(after.tree !== undefined);
      const delta = await diffSnapshots(repo, before, after, { excerptLimit: 10_000, signal });
      assert.deepEqual(delta.files, ["src/app.ts", "src/extra.ts"]);
      assert.ok(delta.diff.includes("+export const b = 3;"));
      assert.ok(delta.diff.includes("+export const extra = true;"));
      assert.equal(delta.lineCount, 4);
      assert.equal(delta.diffCommand, undefined);

      const status = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" });
      assert.match(status, /\?\? src\/extra\.ts/u);

      const cut = await diffSnapshots(repo, before, after, { excerptLimit: 10, signal });
      assert.equal(cut.diffCommand?.endsWith(` ${before.tree} ${after.tree}`), true);

      const same = await diffSnapshots(repo, after, after, { excerptLimit: 10_000, signal });
      assert.deepEqual(same.files, []);
      assert.equal(same.diff, "");
    },
  );
});

function finding(file: string, excerpt: string, blocking = true) {
  return { kind: "bug", file, excerpt, why: "Review this change.", blocking };
}

nodeDescribe("overseer-skeptic grounding and fallback", () => {
  for (const sign of ["+", "-"]) {
    for (const [shape, middle, matches] of [
      ["blank", [sign], true],
      ["whitespace-only", [`${sign}   `], true],
      ["missing", [], false],
      ["non-blank", [`${sign}const middle = 0;`], false],
    ] as const) {
      nodeIt(`checks a signed blank ${sign} against a ${shape} middle row`, () => {
        const file = "src/module.ts";
        const first = `${sign}const first = 1;`;
        const second = `${sign}const second = 2;`;
        const count = middle.length + 2;
        const patch = [
          `diff --git a/${file} b/${file}`,
          `--- a/${file}`,
          `+++ b/${file}`,
          sign === "+" ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`,
          first,
          ...middle,
          second,
        ].join("\n");
        const checked = validateGroundedFindings(
          {
            action: "flag",
            findings: [finding(file, ` \n${first}\n${sign}\n${second}\n\t`), finding(file, sign)],
          },
          [file],
          patch,
        );
        assert.ok(checked.ok);
        assert.deepEqual(
          checked.blocking.map((item) => item.excerpt),
          matches ? ["const first = 1;\n\nconst second = 2;"] : [],
        );
        assert.equal(checked.droppedUngrounded, matches ? 1 : 2);
      });
    }
  }

  for (const eol of ["\n", "\r\n"]) {
    nodeIt(
      `grounds signed and unsigned consecutive changes only within one ${eol === "\n" ? "LF" : "CRLF"} hunk`,
      () => {
        const file = "src/module.ts";
        const deleted = "removed.ts";
        const patch = [
          `diff --git a/${file} b/${file}`,
          `--- a/${file}`,
          `+++ b/${file}`,
          "@@ -1,2 +1,4 @@",
          "-old line",
          "+line1",
          "+line2",
          " unchanged context",
          "+added value",
          "@@ -12 +14,2 @@",
          "+later value",
          " end",
          `diff --git a/${deleted} b/${deleted}`,
          `--- a/${deleted}`,
          "+++ /dev/null",
          "@@ -1 +0,0 @@",
          "-deleted value",
        ].join(eol);
        const checked = validateGroundedFindings(
          {
            action: "flag",
            findings: [
              finding(file, "  +added value"),
              finding(file, "+line1"),
              finding(file, "-old\n+lin"),
              finding(file, ` +line1${eol} +line2`),
              finding(file, "line1\nline2"),
              finding(file, " -old line\n +line1"),
              finding(deleted, "  -deleted value"),
              finding(file, "+line2\nunchanged context"),
              finding(file, "line2\nadded value"),
              finding(file, "+added value\n+later value"),
              finding(file, "+line1\n-line2"),
              finding(file, "  -added value"),
            ],
          },
          [file, deleted],
          patch,
        );
        assert.ok(checked.ok);
        assert.deepEqual(
          checked.blocking.map((item) => item.excerpt),
          [
            "added value",
            "old\nlin",
            "line1\nline2",
            "line1\nline2",
            "old line\nline1",
            "deleted value",
          ],
        );
        assert.equal(checked.droppedUngrounded, 6);
      },
    );
  }

  nodeIt(
    "requires matching changed lines and signs in the named file, never headers or context",
    () => {
      const file = "a/module.ts";
      const other = "café.ts";
      const patch = [
        "diff --git a/a/module.ts b/a/module.ts",
        "index 1234567..9876543 100644",
        "--- a/a/module.ts",
        "+++ b/a/module.ts",
        "@@ -1,2 +1,2 @@ function header()",
        " unchanged context",
        "-removed value",
        "+added value",
        'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
        '--- "a/caf\\303\\251.ts"',
        '+++ "b/caf\\303\\251.ts"',
        "@@ -1 +1,2 @@",
        " unchanged context",
        "+different value",
      ].join("\n");
      const checked = validateGroundedFindings(
        {
          action: "flag",
          findings: [
            ...[
              "unchanged context",
              file,
              "index 1234567",
              "function header()",
              "different value",
              "-added value",
              "+removed value",
              "+added value",
              "-removed value",
            ].map((quote) => finding(file, quote)),
            finding(other, "added value"),
            finding(other, "different value"),
          ],
        },
        [file, other],
        patch,
      );
      assert.ok(checked.ok);
      assert.deepEqual(
        checked.blocking.map((f) => [f.file, f.excerpt]),
        [
          [file, "added value"],
          [file, "removed value"],
          [other, "different value"],
        ],
      );
      assert.equal(checked.droppedUngrounded, 8);
    },
  );
  const sampleDiff = [
    "diff --git a/src/recovery.ts b/src/recovery.ts",
    "index 1111111..2222222 100644",
    "--- a/src/recovery.ts",
    "+++ b/src/recovery.ts",
    "@@ -10,4 +10,5 @@ export function buildRecovery() {",
    "-  const keep = true;",
    "+  const priorWindow = notes.primaryNotePath === undefined ? history : undefined;",
    "+  const limit = 5 * 60_000;",
    " }",
  ].join("\n");

  nodeIt("keeps grounded blocking and non-blocking findings and drops fabricated quotes", () => {
    const raw = JSON.stringify({
      action: "flag",
      findings: [
        {
          kind: "dropped_behavior",
          file: "src/recovery.ts",
          excerpt:
            "+  const priorWindow = notes.primaryNotePath === undefined ? history : undefined;",
          why: "Drops checkpoint even when notes section cannot fit.",
          blocking: true,
        },
        {
          kind: "invented_constraint",
          file: "src/recovery.ts",
          excerpt: "const limit = 5 * 60_000;",
          why: "Arbitrary 5-minute interval instead of 60 seconds.",
          blocking: false,
        },
        {
          kind: "bug",
          file: "src/recovery.ts",
          excerpt: "this line does not exist anywhere in the diff",
          why: "Hallucinated finding must be dropped.",
          blocking: true,
        },
        {
          kind: "bug",
          file: "src/other.ts",
          excerpt: "const limit = 5 * 60_000;",
          why: "Wrong file must be dropped.",
          blocking: true,
        },
      ],
    });
    const checked = validateGroundedFindings(raw, ["src/recovery.ts"], sampleDiff);
    assert.ok(checked.ok);
    assert.equal(checked.blocking.length, 1);
    const [firstBlocking] = checked.blocking;
    assert.ok(firstBlocking !== undefined);
    assert.equal(firstBlocking.file, "src/recovery.ts");
    assert.equal(
      firstBlocking.excerpt,
      "const priorWindow = notes.primaryNotePath === undefined ? history : undefined;",
    );
    assert.equal(checked.notes.length, 1);
    assert.equal(checked.notes[0]?.blocking, false);
    assert.equal(checked.droppedUngrounded, 2);
  });

  nodeIt(
    "turns an all-ungrounded flag response into an ok verdict (zero content-free pauses)",
    () => {
      const raw =
        "```json\n" +
        JSON.stringify({
          action: "flag",
          findings: [
            {
              kind: "bug",
              file: "src/recovery.ts",
              excerpt: "fabricated line",
              why: "No real hunk.",
              blocking: true,
            },
          ],
        }) +
        "\n```";
      const checked = validateGroundedFindings(raw, ["src/recovery.ts"], sampleDiff);
      assert.ok(checked.ok);
      assert.equal(checked.blocking.length, 0);
      assert.equal(checked.notes.length, 0);
      assert.equal(checked.droppedUngrounded, 1);
    },
  );

  nodeIt("falls back after transport errors and malformed verdicts", async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-base-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo);

    const haiku = makeModel("cloudflare-ai-gateway", "claude-haiku-5-5", false);
    const directHaiku = {
      ...makeModel("anthropic", "claude-haiku-5-5", false),
      api: "anthropic-messages",
      compat: { supportsStrictTools: true },
    } satisfies Model<"anthropic-messages">;
    const gatewayLuna = makeModel("cloudflare-ai-gateway", "gpt-6-luna", true);
    const luna = makeModel("openai", "gpt-6-luna", true);
    const asked: string[] = [];
    const recorded: UsageRecord[] = [];
    const malformed = {
      ...fakeAssistant('{"action":"ok","findings":[]}}'),
      provider: gatewayLuna.provider,
      model: gatewayLuna.id,
      responseModel: "gpt-6-luna-actual",
    };
    const models = [haiku, directHaiku, gatewayLuna, luna];
    let systemPrompt = "";
    const registry: SkepticModelRegistry = {
      getAvailable: () => models,
      find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
      streamSimple: (model, context) => ({
        result: async () => {
          systemPrompt = context.systemPrompt ?? "";
          asked.push(`${model.provider}/${model.id}`);
          if (model === haiku) {
            return fakeAssistant("", "error", "rate limited");
          }
          if (model === directHaiku) {
            const response = await streamMalformedAnthropicVerdict(
              directHaiku,
              context,
              "report_findings",
            );
            const call = response.content[0];
            assert.ok(call?.type === "toolCall" && call.argumentsError !== undefined);
            return {
              ...response,
              content: [{ ...call, argumentsError: `${call.argumentsError} 401 unauthorized` }],
            };
          }
          if (model === gatewayLuna) {
            return malformed;
          }
          return fakeAssistant(
            JSON.stringify({
              action: "flag",
              findings: [
                {
                  kind: "dropped_behavior",
                  file: "src/recovery.ts",
                  excerpt:
                    "const priorWindow = notes.primaryNotePath === undefined ? history : undefined;",
                  why: "Drops checkpoint before checking whether notes fit.",
                  blocking: true,
                },
              ],
            }),
          );
        },
      }),
    };

    const failed = new Set<string>();
    const outcome = await evaluateLiveSkeptic(base, launch, {
      modelRegistry: registry,
      recordUsage: (usage) => {
        recorded.push(usage);
      },
      judgeSpec: "auto",
      ownerContext: "Never drop both checkpoint and notes.",
      taskPrompt: launch.prompt,
      guidance: [],
      changedFiles: ["src/recovery.ts"],
      diff: sampleDiff,
      failed,
      signal: undefined,
    });
    assert.equal(
      outcome.kind,
      "verdict",
      outcome.kind === "unavailable" ? outcome.error : undefined,
    );
    assert.match(
      systemPrompt,
      /`excerpt`.*at least 6 characters.*consecutive `\+` or `-` lines in that file/u,
    );
    assert.match(systemPrompt, /deletions.*excluding diff markers.*context lines/iu);
    assert.match(systemPrompt, /In `why`.*concrete trigger.*resulting harm.*contrary evidence/u);
    assert.match(
      systemPrompt,
      /Mid-run.*`blocking: true`.*material correctness.*poor UX.*hold.*weakened or fake test.*One reachable path.*independent of unfinished work/u,
    );
    assert.match(systemPrompt, /minor polish and optional hardening.*`blocking: false`.*mid-run/u);
    assert.match(
      systemPrompt,
      /At settlement.*Block every remaining defect.*one reachable path.*`blocking: false`.*safely ship unchanged/u,
    );
    assert.deepEqual(asked, [
      "cloudflare-ai-gateway/claude-haiku-5-5",
      "cloudflare-ai-gateway/claude-haiku-5-5",
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-haiku-5-5",
      "cloudflare-ai-gateway/gpt-6-luna",
      "cloudflare-ai-gateway/gpt-6-luna",
      "openai/gpt-6-luna",
    ]);
    assert.equal(outcome.verdict.model, "openai/gpt-6-luna:medium");
    assert.equal(outcome.verdict.blocking.length, 1);
    assert.equal(outcome.checkpoint.outcome, "flagged");
    assert.equal(outcome.checkpoint.failed?.length, 3);
    assert.equal(recorded.length, 5, "count malformed completions but skip transport errors");
    assert.deepEqual(recorded[2], {
      kind: "overseer_skeptic",
      provider: "cloudflare-ai-gateway",
      model: "gpt-6-luna-actual",
      usage: malformed.usage,
    });
    assert.equal(outcome.checkpoint.failed[0]?.reason, "rate limited");
    assert.match(
      outcome.checkpoint.failed[1]?.reason ?? "",
      /Received arguments:[\s\S]*401 unauthorized/u,
    );
    assert.equal(outcome.checkpoint.failed[2]?.reason, "response did not contain valid JSON");
    assert.deepEqual([...failed], [], "transient errors only affect this checkpoint");
  });

  nodeIt(
    "auto uses the preferred route and thinking level as earlier reviewers become unavailable",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-g4-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo);

      const expected = [
        ["cloudflare-ai-gateway", "gpt-6.2-sol", "low"],
        ["openai", "gpt-6.2-sol", "low"],
        ["cloudflare-ai-gateway", "gpt-6.1-terra", "low"],
        ["openai", "gpt-6.1-terra", "low"],
        ["cloudflare-ai-gateway", "claude-haiku-5-5", "medium"],
        ["anthropic", "claude-haiku-5-5", "medium"],
        ["google", "gemini-helium", "medium"],
        ["google", "gemini-4-hydrogen", "medium"],
        ["google", "gemini-3.8-flash", "medium"],
        ["cloudflare-ai-gateway", "gpt-6-luna", "medium"],
        ["openai", "gpt-6-luna", "medium"],
      ] as const;
      const models = expected.map(([provider, id]) => makeModel(provider, id)).reverse();
      const calls: unknown[] = [];
      const modelRegistry: SkepticModelRegistry = {
        getAvailable: () => models,
        find: () => undefined,
        streamSimple: (model, _, options) => ({
          result: async () => {
            calls.push([model.provider, model.id, options?.reasoning]);
            return fakeAssistant('{"action":"ok","findings":[]}');
          },
        }),
      };
      for (const [provider, id, thinking] of expected) {
        const outcome = await evaluateLiveSkeptic(base, launch, {
          modelRegistry,
          judgeSpec: "auto",
          ownerContext: undefined,
          taskPrompt: launch.prompt,
          guidance: [],
          changedFiles: ["src/recovery.ts"],
          diff: sampleDiff,
          failed: new Set(),
          signal: undefined,
        });
        assert.equal(outcome.kind, "verdict");
        assert.equal(outcome.verdict.model, `${provider}/${id}:${thinking}`);
        assert.equal(outcome.checkpoint.thinking, thinking);
        models.pop();
      }
      assert.deepEqual(calls, expected);
    },
  );

  nodeIt("explicit reviewers use only the named route and keep thinking literal", () => {
    const sol = makeModel("openai", "gpt-6.2-sol");
    const registry = makeStreamRegistry(
      [makeModel("cloudflare-ai-gateway", sol.id), sol],
      async () => fakeAssistant('{"action":"ok","findings":[]}'),
    );
    for (const [suffix, thinking] of [
      ["", undefined],
      [":high", "high"],
      [":off", undefined],
    ] as const) {
      assert.deepEqual(resolveCandidates(registry, `openai/gpt-6.2-sol${suffix}`), [
        { model: sol, thinking },
      ]);
    }
  });

  nodeIt(
    "expands ordered reviewer chains, skipping missing and duplicate routes before demotion",
    () => {
      const sol = makeModel("openai", "gpt-6.2-sol");
      const gateway = makeModel("cloudflare-ai-gateway", sol.id);
      const codex = makeModel("openai-codex", sol.id);
      const registry = makeStreamRegistry([gateway, sol, codex], async () => fakeAssistant(""));
      const spec = "missing/model,openai-codex/gpt-6.2-sol:low,openai/gpt-6.2-sol:low,auto,auto";
      const first = { model: codex, thinking: "low" };
      const second = { model: sol, thinking: "low" };
      const third = { model: gateway, thinking: "low" };
      assert.deepEqual(resolveCandidates(registry, spec), [first, second, third]);
      const unauthenticated = { ...registry, getAvailable: () => [gateway] };
      assert.deepEqual(resolveCandidates(unauthenticated, "openai-codex/gpt-6.2-sol:low,auto"), [
        third,
      ]);
      assert.deepEqual(resolveCandidates(unauthenticated, "openai-codex/gpt-6.2-sol:low"), [first]);
      assert.throws(
        () => resolveCandidates(unauthenticated, "openai-codex/gpt-6.2-sol,openai/gpt-6.2-sol"),
        /No Overseer reviewer/u,
      );
      assert.deepEqual(
        resolveCandidates(registry, spec, new Set(["openai-codex/gpt-6.2-sol:low"])),
        [second, third, first],
      );
      assert.throws(() => resolveCandidates(registry, "missing/model"), {
        message: "Configured Overseer reviewer 'missing/model' is not an available model.",
      });
      assert.throws(
        () => resolveCandidates(registry, "missing/model,absent/id"),
        /No Overseer reviewer/u,
      );
      assert.throws(
        () => resolveCandidates(registry, "typo,auto"),
        /'typo' is not an available model/u,
      );
    },
  );

  nodeIt(
    "aborts an in-flight skeptic request when overseer judge is toggled off live",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-abort-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo);
      writeLiveOverseer(base, { enabled: true, judge: "auto" });

      const haiku = makeModel("cloudflare-ai-gateway", "claude-haiku-5-5", false);
      let aborted = false;
      const registry = makeStreamRegistry([haiku], (_model, _prompt, signal) => {
        return new Promise<AssistantMessage>((resolve) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            resolve(fakeAssistant("", "aborted"));
          });
          setTimeout(() => {
            writeLiveOverseer(base, { enabled: true, judge: "off" });
          }, 30);
        });
      });

      const outcome = await evaluateLiveSkeptic(base, launch, {
        modelRegistry: registry,
        judgeSpec: "auto",
        ownerContext: undefined,
        taskPrompt: launch.prompt,
        guidance: [],
        changedFiles: ["src/recovery.ts"],
        diff: sampleDiff,
        failed: new Set(),
        signal: undefined,
      });
      assert.equal(aborted, true);
      assert.equal(outcome.kind, "disabled");
    },
  );

  nodeIt(
    "validates report_findings tool calls via pi-ai and sends the full diff without client-side slicing",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-tool-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo);

      const model = makeModel("cloudflare-ai-gateway", "claude-haiku-5-5", false);
      let capturedPrompt = "";
      const tailMarker = "+export const tailSentinel = true;";
      const bigDiff = `${sampleDiff}\n+${"x".repeat(30_000)}\n${tailMarker}\n`;
      const registry = makeStreamRegistry([model], async (_model, prompt) => {
        capturedPrompt = prompt;
        return {
          ...fakeAssistant(""),
          content: [
            {
              type: "toolCall",
              id: "tc-1",
              name: "report_findings",
              arguments: {
                action: "flag",
                findings: [
                  {
                    kind: "dropped_behavior",
                    file: "src/recovery.ts",
                    excerpt:
                      "const priorWindow = notes.primaryNotePath === undefined ? history : undefined;",
                    why: "Drops checkpoint unconditionally.",
                    blocking: true,
                  },
                ],
              },
            },
          ],
        };
      });

      const outcome = await evaluateLiveSkeptic(base, launch, {
        modelRegistry: registry,
        judgeSpec: "auto",
        ownerContext: undefined,
        taskPrompt: launch.prompt,
        guidance: [],
        changedFiles: ["src/recovery.ts"],
        diff: bigDiff,
        failed: new Set(),
        signal: undefined,
      });
      assert.equal(outcome.kind, "verdict");
      assert.equal(outcome.verdict.blocking.length, 1);
      assert.ok(capturedPrompt.includes(tailMarker));
    },
  );
});

nodeDescribe("overseer controller & owner context", () => {
  nodeIt(
    "does not require a contract when overseer is enabled and captures recent owner messages",
    async (t) => {
      assert.deepEqual(splitModelSpec("cloudflare-ai-gateway/gpt-6-luna:medium"), {
        defaultModel: "cloudflare-ai-gateway/gpt-6-luna",
        defaultThinking: "medium",
      });
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-ctrl-"));
      let controller: OverseerController | undefined;
      const native = await createNativeSessionFixture({
        cwd: root,
        agentDir: root,
        configure: (pi) => {
          controller = new OverseerController(pi);
          controller.register();
        },
      });
      t.after(async () => {
        await native.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      });

      const command = native.extensions[0]?.commands.get("overseer");
      assert.ok(command !== undefined && controller !== undefined);
      await command.handler("on", native.session.extensionRunner.createCommandContext());
      native.session.sessionManager.appendMessage({
        role: "user",
        content: "Preserve this owner decision.",
        timestamp: 1,
      });
      const branches = t.mock.method(native.session.sessionManager, "getBranch");
      const detached = controller.syncLiveContext(native.context);
      assert.match(detached ?? "", /Preserve this owner decision/u);
      assert.equal(controller.syncLiveContext(native.context, root), detached);
      assert.equal(readLiveOverseerContext(root)?.ownerContext, detached);
      assert.equal(branches.mock.calls.length, 1);
      const prepared = controller.prepareDelegation({ prompt: "Build feature X" });
      assert.deepEqual(prepared, { overseer: { enabled: true, judge: "auto" } });

      const judgeCmd = native.extensions[0]?.commands.get("overseer-judge");
      native.session.setScopedModels([
        { model: makeModel("google", "scoped-reviewer"), thinkingLevel: "medium" },
        { model: native.faux.getModel() },
      ]);
      const completionItems = await judgeCmd?.getArgumentCompletions?.("google/");
      const googleCompletions = completionItems?.map((c) => c.value);
      assert.deepEqual(googleCompletions, ["google/scoped-reviewer:medium"]);

      const ownerContext = captureOwnerContext({
        getBranch: () =>
          Array.from({ length: 6 }, (_, i) => ({
            type: "message",
            id: `u${i + 1}`,
            parentId: i === 0 ? null : `u${i}`,
            timestamp: "2026-11-23T00:00:00Z",
            message: {
              role: "user",
              content:
                i === 5
                  ? [{ type: "text", text: `Rule 6: ${"z".repeat(3_000)}` }]
                  : `Rule ${i + 1}: keep earlier owner instruction`,
              timestamp: i + 1,
            },
          })),
      });
      assert.ok(ownerContext !== undefined);
      assert.match(ownerContext, /Rule 1: keep earlier owner instruction/u);
      assert.match(ownerContext, /Rule 6: zzz/u);
      assert.ok(ownerContext.length > 3_000);

      const withAskQuestion = captureOwnerContext({
        getBranch: () => [
          {
            type: "message",
            id: "a1",
            parentId: null,
            timestamp: "2026-11-23T00:00:01Z",
            message: fakeAssistant("Option A or B?"),
          },
          {
            type: "message",
            id: "u1",
            parentId: "a1",
            timestamp: "2026-11-23T00:00:02Z",
            message: { role: "user", content: "a", timestamp: 2 },
          },
          {
            type: "message",
            id: "aq1",
            parentId: "u1",
            timestamp: "2026-11-23T00:00:03Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-aq1",
              toolName: "ask_question",
              content: [{ type: "text", text: "User answered: Keep bullet, drop clause." }],
              isError: false,
              timestamp: 3,
              details: {
                cancelled: false,
                timedOut: false,
                answers: [{ id: "q1", question: "Narrow?", answer: "Keep bullet, drop clause." }],
              },
            },
          },
          {
            type: "message",
            id: "aq-afk",
            parentId: "aq1",
            timestamp: "2026-11-23T00:00:04Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-aq-afk",
              toolName: "ask_question",
              content: [{ type: "text", text: "Mitch is currently AFK." }],
              isError: false,
              timestamp: 4,
              details: { cancelled: false, timedOut: true, answers: [] },
            },
          },
        ],
      });
      assert.ok(withAskQuestion !== undefined);
      assert.match(withAskQuestion, /\[Assistant before owner reply\]\nOption A or B\?/u);
      assert.match(withAskQuestion, /\[Owner\]\na/u);
      assert.match(
        withAskQuestion,
        /\[Owner answered ask_question\]\nQ: Narrow\?\nA: Keep bullet, drop clause\./u,
      );
    },
  );
});

async function waitForEscalation(escFile: string): Promise<Escalation> {
  await waitFor(() => fs.existsSync(escFile), `escalation at ${escFile}`);
  const escalation = read(escFile, escalationSchema);
  assert.ok(escalation);
  return escalation;
}

function assertScorecardContext(prompt: string): void {
  const [patches = "", supplement = ""] = prompt.split("## Supplemental snapshot context");
  const [full = "", focus = ""] = patches.split("## Incremental review focus");
  assert.match(full, /#1 shape_check approved/u);
  assert.match(full, /\+export const a = 10;/u);
  assert.match(full, /\+assert.equal\(a, 10\);/u);
  assert.match(full, /\+The app returns ten/u);
  assert.doesNotMatch(focus, /app\.ts|app\.test\.ts/u);
  assert.ok(supplement.includes('{"path":"src/app.ts","bytes":21,"lines":1}'));
}

const emptyBoundaryContext = {
  pendingMessages: [],
  contextEntries: [],
  contextMessages: [],
  llmMessages: [],
  canContinue: false,
};

function makeTurnEvent(toolName: string, toolCallId = "t1"): TurnEndEvent {
  return {
    type: "turn_end",
    turnIndex: 0,
    message: fakeAssistant("ran tool"),
    messageEntryId: "m1",
    toolResultEntryIds: ["tr1"],
    toolResults: [
      {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1,
      },
    ],
    entries: [],
    continue: false,
    outcome: "completed",
    context: emptyBoundaryContext,
  };
}

function toolReceipt(toolName: string, input: Record<string, unknown>) {
  return {
    type: "tool_result" as const,
    toolName,
    toolCallId: "t1",
    input,
    content: [],
    details: undefined,
    isError: false,
  };
}

const makeErrorTurn = (index: number): TurnEndEvent => ({
  type: "turn_end",
  turnIndex: index,
  message: fakeAssistant("tool failed"),
  messageEntryId: `err-msg-${index}`,
  toolResultEntryIds: [`err-tr-${index}`],
  toolResults: [
    {
      role: "toolResult",
      toolCallId: `err-tc-${index}`,
      toolName: "read",
      content: [{ type: "text", text: "ENOENT" }],
      isError: true,
      timestamp: index,
    },
  ],
  entries: [],
  continue: false,
  outcome: "completed",
  context: emptyBoundaryContext,
});

const settleEvent = {
  type: "agent_before_settle" as const,
  outcome: "completed" as const,
  entries: [],
  continue: false,
  context: emptyBoundaryContext,
};

async function startSentinel(
  t: TestContext,
  cwd: string,
  options: Partial<Launch> & {
    initiallyOff?: boolean;
    admitPending?: () => void;
    queueCorrections?: (commands: readonly SteerCommand[]) => void;
    hasActiveBackgroundWork?: () => Promise<boolean>;
  } = {},
) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-"));
  const { initiallyOff, admitPending, queueCorrections, hasActiveBackgroundWork, ...overrides } =
    options;
  const launch = makeLaunch(base, cwd, overrides);
  if (initiallyOff === true) {
    delete launch.overseer;
  }
  const stop = new AbortController();
  const sentinel = new OverseerSentinel({
    base,
    signal: stop.signal,
    activeLaunch: () => launch,
    activeRunBaseline: () => new Set<string>(),
    ...(hasActiveBackgroundWork === undefined ? {} : { hasActiveBackgroundWork }),
    isStopping: () => stop.signal.aborted,
    ...(admitPending === undefined ? {} : { admitPending }),
    queueCorrections: queueCorrections ?? (() => assert.fail("unexpected correction")),
  });
  const native = await createNativeSessionFixture({
    cwd,
    agentDir: base,
    configure: (pi) => sentinel.attach(pi),
  });
  t.after(async () => {
    stop.abort();
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await sentinel.enter(native.pi, native.context);
  const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
  const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
  const toolResult = native.extensions[0]?.handlers.get("tool_result")?.[0];
  assert.ok(turnEnd && beforeSettle && toolResult);
  return {
    base,
    launch,
    context: native.context,
    pi: native.pi,
    stop,
    sessionManager: native.session.sessionManager,
    sentinel,
    runner: native.session.extensionRunner,
    toolResult,
    changedFiles: (directory: string) =>
      sentinel.changedFiles(native.pi, { ...native.context, cwd: directory }),
    turnEnd,
    beforeSettle,
    escFile: path.join(runDirectory(base, launch.id), "escalation.json"),
  };
}

type SentinelFixture = Awaited<ReturnType<typeof startSentinel>>;

function sendTool(
  fixture: Pick<SentinelFixture, "context" | "toolResult">,
  cwd: string,
  toolName: string,
  input: Record<string, unknown>,
) {
  return fixture.toolResult(toolReceipt(toolName, input), { ...fixture.context, cwd });
}

function startJob(
  fixture: Pick<SentinelFixture, "context" | "toolResult">,
  cwd: string,
  id: string,
  command = "generate",
) {
  return fixture.toolResult(
    {
      ...toolReceipt("background_command", { action: "start", command }),
      toolCallId: id,
      details: { id },
    },
    { ...fixture.context, cwd },
  );
}

function completeJobs(runner: SentinelFixture["runner"], ...jobIds: string[]) {
  return runner.emitMessageEnd({
    type: "message_end",
    message: {
      role: "custom",
      customType: "background-command-complete",
      details: { jobIds },
      content: "",
      display: false,
      timestamp: Date.now(),
    },
  });
}

function boundaryCompletion(...jobIds: string[]) {
  return {
    type: "custom_message" as const,
    customType: "background-command-complete",
    content: "",
    display: false,
    details: { jobIds },
  };
}

nodeDescribe("overseer sentinel checkpoints", () => {
  for (const guided of [false, true]) {
    nodeIt(
      `a deferred checkpoint admits the full correction batch ${guided ? "between earlier and later guidance" : "in one turn"}`,
      async (t) => {
        const cwd = initGitRepo(t);
        const native = await createNativeSessionFixture({ cwd, agentDir: path.join(cwd, ".git") });
        t.after(native.dispose);
        const { session, faux } = native;
        if (!reporting(session)) {
          t.skip("requires background work reporting");
          return;
        }
        const wait = new BackgroundWait(session, path.join(cwd, "waiting.json"));
        const requests: string[] = [];
        faux.setResponses(
          Array.from({ length: 2 }, () => (context) => {
            requests.push(JSON.stringify(context.messages));
            return fauxAssistantMessage("Corrected.");
          }),
        );
        const delivered: string[] = [];
        session.subscribe((event) => {
          if (
            event.type === "message_start" &&
            (event.message.role === "user" || event.message.role === "custom")
          ) {
            delivered.push(JSON.stringify(event.message.content));
          }
        });
        let pending = true;
        await wait.settled(() => {
          if (!pending) {
            return;
          }
          pending = false;
          assert.ok(wait.checkpoint);
          if (guided) {
            wait.guide("Earlier guidance");
          }
          queueCheckpointCorrections(
            session,
            ["First correction", "Second correction"].map((prompt, index) => ({
              action: "steer",
              id: `fix-${index}`,
              prompt,
              runId: "run-1",
              createdAt: index,
            })),
            wait.checkpoint,
          );
          if (guided) {
            wait.guide("Later guidance");
          }
          return Promise.resolve();
        });
        const expected = guided
          ? ["Earlier guidance", "First correction", "Second correction", "Later guidance"]
          : ["First correction", "Second correction"];
        const markers = /(?:Earlier|Later) guidance|(?:First|Second) correction/gu;
        assert.deepEqual(delivered.join("\n").match(markers), expected);
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0]?.match(markers), expected);
      },
    );
  }

  nodeIt("starts a pinned child before its live and shadow judges are ready", async (t) => {
    const sdk = await loadSDK(packageRoot());
    if (process.env.PI_COMPAT_HOST !== "fork") {
      t.skip("This host loads all providers before returning services");
      return;
    }
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-judges-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const gateway = "cloudflare-ai-gateway";
    const launch = makeLaunch(base, repo, {
      entry: path.join(base, "fixture.js"),
      provider: "openai",
      model: "gpt-6.2-sol",
      overseer: { enabled: true, judge: "auto", shadowJudge: `${gateway}/gpt-6.1-terra:low` },
    });
    fs.writeFileSync(launch.entry, "export default () => {};");
    fs.mkdirSync(launch.agentDir);
    let credential: Socket | undefined;
    const server = createServer((socket) => {
      credential = socket;
    });
    t.after(() => {
      credential?.destroy();
      server.close();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const key = `!node -e "require('net').connect(${address.port},'127.0.0.1').pipe(process.stdout)"`;
    fs.writeFileSync(
      path.join(launch.agentDir, "auth.json"),
      JSON.stringify({
        openai: { type: "api_key", key: "test" },
        [gateway]: { type: "api_key", key },
      }),
    );
    fs.writeFileSync(
      path.join(launch.agentDir, "models.json"),
      JSON.stringify({
        providers: {
          [gateway]: {
            baseUrl: "https://example.invalid",
            api: "openai-responses",
            models: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }],
          },
        },
      }),
    );
    const stalled = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      credential?.destroy();
      stalled.reject(
        new assert.AssertionError({
          message:
            "Pinned child services did not start within 5s with the gateway credential gated",
        }),
      );
    }, 5_000);
    const prepared = await Promise.race([
      prepareChildServices(sdk, launch, undefined),
      stalled.promise,
    ]).finally(() => clearTimeout(timer));
    const { services } = prepared;
    const { modelRuntime } = services;
    t.after(() => modelRuntime.dispose());
    await waitFor(() => credential !== undefined, "judge credential command");
    assert.ok(credential && !credential.destroyed);
    const model = modelRuntime.getModel(launch.provider, launch.model);
    assert.ok(model);
    const sentinel = new OverseerSentinel({
      base,
      signal: t.signal,
      activeLaunch: () => launch,
      activeRunBaseline: () => new Set(),
      isStopping: () => false,
      queueCorrections: () => assert.fail("unexpected correction"),
    });
    const { api } = prepared.bind(launch, {
      directory: runDirectory(base, launch.id),
      token: "test",
      saved: undefined,
      sentinel,
      started: () => undefined,
      tool: () => assert.fail("unexpected tool execution"),
    });
    assert.ok(api);
    const { session } = await sdk.createAgentSessionFromServices({
      services,
      model,
      sessionManager: sdk.SessionManager.inMemory(repo),
    });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: "print" });
    const context = session.extensionRunner.createContext();
    await sentinel.enter(api, context);
    const registry = context.modelRegistry;
    const available = registry.getAvailable();
    assert.ok(available.some((m) => m.provider === "openai" && m.id === launch.model));
    assert.ok(!available.some((m) => m.provider === gateway));
    const { streamSimple } = makeStreamRegistry([], () =>
      Promise.resolve(fakeAssistant('{"action":"ok","findings":[]}')),
    );
    Object.assign(registry, { streamSimple });
    assert.ok(hasStartupWait(modelRuntime));
    const waits = t.mock.method(modelRuntime, "waitForStartup");
    const reads = t.mock.method(registry, "getAvailable");
    fs.writeFileSync(path.join(repo, "change.txt"), "review me\n");
    const review = session.extensionRunner.emitBoundary(settleEvent, () => emptyBoundaryContext);
    await waitFor(() => waits.mock.callCount() >= 2 || reads.mock.callCount() > 0, "judge lookup");
    assert.equal(reads.mock.callCount(), 0);
    assert.deepEqual(
      waits.mock.calls.map(({ arguments: args }) => args[0]),
      [undefined, gateway],
    );
    credential.end("test-key");
    await review;
    const receipt = path.join(launch.agentDir, "overseer-shadow", "comparisons.jsonl");
    await waitFor(() => fs.existsSync(receipt) && fs.statSync(receipt).size > 0, "shadow review");
    const row = json(fs.readFileSync(receipt, "utf8"));
    assert.equal(record(row.production).model, `${gateway}/gpt-6.2-sol`);
    assert.equal(record(row.shadow).model, `${gateway}/gpt-6.1-terra`);
    assert.equal(row.comparison, "agree-ok");
  });

  nodeIt(
    "detached child shadows cannot pause, change review history or publish checkpoints",
    { timeout: 10_000 },
    async (t) => {
      const repo = initGitRepo(t);
      const { base, launch, context, beforeSettle, escFile, sentinel } = await startSentinel(
        t,
        repo,
        {
          overseer: { enabled: true, judge: "test/main", shadowJudge: "test/experiment:low" },
        },
      );
      const file = path.join(launch.agentDir, "overseer-shadow", "comparisons.jsonl");
      const lines = () =>
        fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
      const pending = Promise.withResolvers<AssistantMessage>();
      const production: string[] = [];
      const signals: AbortSignal[] = [];
      const ok = fakeAssistant('{"action":"ok","findings":[]}');
      Object.assign(
        context.modelRegistry,
        makeStreamRegistry(
          [makeModel("test", "main"), makeModel("test", "experiment")],
          async (model, prompt, signal) => {
            if (model.id === "main") {
              production.push(prompt);
              return ok;
            }
            assert.ok(signal);
            signals.push(signal);
            if (signals.length === 1) {
              return pending.promise;
            }
            if (signals.length === 2) {
              throw new TypeError("private /tmp/error");
            }
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return fakeAssistant("", "aborted");
          },
        ),
      );
      const review = async (line: string) => {
        fs.writeFileSync(path.join(repo, "private.txt"), `${line}\n`);
        await beforeSettle(settleEvent, context);
        assert.equal(sentinel.isPaused(), false);
        assert.equal(fs.existsSync(escFile), false);
      };
      await review("private change");
      await waitFor(() => signals.length === 1, "detached child shadow");
      assert.equal(fs.existsSync(file), false);
      pending.resolve(
        fakeAssistant(
          JSON.stringify({
            action: "flag",
            findings: [
              finding("private.txt", "private change"),
              finding("private.txt", "private change", false),
              finding("private.txt", "unrelated text"),
            ],
          }),
        ),
      );
      await waitFor(() => lines().length === 1, "child comparison");
      const row = json(lines()[0] ?? "");
      assert.equal(row.kind, "child-final");
      assert.equal(row.comparison, "shadow-only-flag");
      assert.equal(record(row.shadow).groundedCount, 2);
      assert.equal(record(row.shadow).blockingCount, 1);
      assert.equal(record(row.shadow).noteCount, 1);
      assert.equal(record(row.production).thinking, "off");
      assert.equal(record(row.shadow).thinking, "low");
      assert.equal(record(row.shadow).droppedCount, 1);
      await review("second private change");
      await waitFor(() => lines().length === 2, "shadow failure");
      assert.equal(json(lines()[1] ?? "").comparison, "incomplete");
      assert.doesNotMatch(production[1] ?? "", /Review this change\./u);
      await review("third private change");
      await waitFor(() => signals.length === 3, "pending child shadow");
      writeLiveOverseer(base, { enabled: true, judge: "test/main" });
      await waitFor(
        () => signals[2]?.aborted === true && lines().length === 3,
        "shadow disabled live",
      );
      await review("fourth private change");
      assert.deepEqual(
        readJudgeCheckpoints(base, launch.id).map((entry) => entry.outcome),
        ["ok", "ok", "ok", "ok"],
      );
      assert.deepEqual(readOverseerNotes(base, launch.id), []);
      assert.equal(
        context.sessionManager.getEntries().filter((entry) => entry.type === "usage").length,
        4,
      );
      assert.doesNotMatch(
        lines().join(""),
        /private|\/tmp|edit\.txt|diff --git|Review this change/iu,
      );
      assert.equal(signals.length, 3);
    },
  );

  nodeIt(
    "reports the pruned full base even when the approved tree still yields a readable focus",
    async (t) => {
      const repo = initGitRepo(t);
      const app = path.join(repo, "src", "app.ts");
      fs.writeFileSync(app, "uncommitted baseline\n");
      const { base, launch, context, turnEnd, toolResult, beforeSettle, escFile } =
        await startSentinel(t, repo);
      writeLiveOverseer(base, { enabled: true, judge: "auto", structuralCheckpoints: true });
      fs.writeFileSync(app, "approved implementation\n");
      execFileSync("git", ["commit", "-qam", "Keep approved tree reachable"], { cwd: repo });
      await toolResult(toolReceipt("write", { path: "src/app.ts" }), context);
      const shape = Promise.resolve(turnEnd(makeTurnEvent("write"), context));
      const checkpoint = await waitForEscalation(escFile);
      resolveActiveEscalation(base, launch, "approved");
      await shape;
      assert.equal(checkpoint.kind, "shape_check");
      writeLiveOverseer(base, { enabled: true, judge: "auto", structuralCheckpoints: false });
      execFileSync("git", ["prune", "--expire=now"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "tiny.txt"), "one line\n");
      let settled = false;
      const final = Promise.resolve(beforeSettle(settleEvent, context)).finally(() => {
        settled = true;
      });
      await waitFor(() => settled || fs.existsSync(escFile), "settlement or unreadable full diff");
      assert.equal(settled, false, "an unreviewable intended change requires a final warning");
      const warning = await waitForEscalation(escFile);
      resolveActiveEscalation(base, launch, "approved");
      await final;
      assert.equal(warning.kind, "final_diff");
      assert.match(warning.summary, /unreadable or pruned/u);
      assert.equal(warning.since, "entry");
      assert.deepEqual(warning.changedFiles, [UNREADABLE_DIFF_MARKER]);
      assert.equal(warning.stat, undefined);
      assert.equal(warning.diffExcerpt, "");
      assert.deepEqual(readJudgeCheckpoints(base, launch.id), []);
      assert.equal(await beforeSettle(settleEvent, context), undefined);
    },
  );

  nodeIt(
    "retries a dropped stream once, falls back, then starts the next checkpoint with the primary",
    async (t) => {
      const repo = initGitRepo(t);
      const { base, launch, context, beforeSettle } = await startSentinel(t, repo);
      const primary = makeModel("anthropic", "claude-haiku-5-5");
      const fallback = makeModel("openai", "gpt-6-luna");
      const attempts: string[] = [];
      Object.assign(
        context.modelRegistry,
        makeStreamRegistry([primary, fallback], async (model) => {
          attempts.push(model.id);
          if (attempts.length === 1) {
            throw new Error("socket reset");
          }
          if (attempts.length === 2) {
            return fakeAssistant("", "error", "stream ended before message_stop");
          }
          return fakeAssistant('{"action":"ok","findings":[]}');
        }),
      );
      for (const line of ["first", "second"]) {
        fs.writeFileSync(path.join(repo, "edit.txt"), line);
        await beforeSettle(settleEvent, context);
      }
      assert.deepEqual(attempts, [primary.id, primary.id, fallback.id, primary.id]);
      assert.deepEqual(
        readJudgeCheckpoints(base, launch.id).map((c) => c.failed?.length),
        [1, undefined],
      );
      const checkpoints = readJudgeCheckpoints(base, launch.id);
      assert.deepEqual(
        checkpoints.map((c) => c.attempts),
        [3, 1],
      );
      assert.ok(checkpoints.every((c) => c.thinking === "medium" && (c.durationMs ?? -1) >= 0));
      assert.doesNotMatch(JSON.stringify(checkpoints), /Fix recovery|edit\.txt|diff --git/u);
    },
  );

  nodeIt(
    "tries a larger reviewer or records unavailability instead of sending only omissions",
    async (t) => {
      const repo = initGitRepo(t);
      const { base, launch, context, beforeSettle } = await startSentinel(t, repo);
      const models = [{ ...makeModel("anthropic", "claude-haiku-5-5"), contextWindow: 8192 }];
      const calls: string[] = [];
      const line = "export const value = 1;\n";
      Object.assign(
        context.modelRegistry,
        makeStreamRegistry(models, async (model, prompt) => {
          calls.push(model.provider);
          assert.ok(prompt.includes(`+${line}`));
          return fakeAssistant('{"action":"ok","findings":[]}');
        }),
      );
      const source = path.join(repo, "big.ts");
      fs.writeFileSync(source, line.repeat(2000));
      await beforeSettle(settleEvent, context);
      assert.deepEqual(calls, []);
      assert.ok(judgeUnavailable(base, launch.id));
      models.push(makeModel("google", "gemini-3.8-flash"));
      fs.appendFileSync(source, line);
      await beforeSettle(settleEvent, context);
      assert.deepEqual(calls, ["google"]);
      assert.equal(judgeUnavailable(base, launch.id), undefined);
      assert.deepEqual(
        readJudgeCheckpoints(base, launch.id).map((c) => c.outcome),
        ["unavailable", "ok"],
      );
    },
  );

  nodeIt("immediately skips an unauthorized reviewer for this run only", async (t) => {
    const repo = initGitRepo(t);
    const preferred = makeModel("anthropic", "claude-haiku-5-5");
    const fallback = makeModel("openai", "gpt-6-luna");
    const attempts: string[] = [];
    const registry = makeStreamRegistry([preferred, fallback], async (model) => {
      attempts.push(model.id);
      if (attempts.length === 1) {
        return {
          ...fakeAssistant("", "error", "Request failed"),
          diagnostics: [{ type: "error", timestamp: 0, error: { message: "err", code: 401 } }],
        };
      }
      return attempts.length === 4
        ? fakeAssistant("", "error", "invalid_grant: refresh token expired")
        : fakeAssistant('{"action":"ok","findings":[]}');
    });
    const first = await startSentinel(t, repo);
    Object.assign(first.context.modelRegistry, registry);
    const check = async (fixture: typeof first, content: string) => {
      fs.writeFileSync(path.join(repo, "edit.txt"), content);
      await fixture.beforeSettle(settleEvent, fixture.context);
    };
    await check(first, "first\n");
    await check(first, "second\n");
    assert.deepEqual(attempts, [preferred.id, fallback.id, fallback.id]);
    await check(first, "third\n");
    assert.deepEqual(attempts.slice(3), [fallback.id]);
    const last = readJudgeCheckpoints(first.base, first.launch.id).at(-1);
    assert.ok(last);
    assert.equal(last.outcome, "unavailable");
    assert.equal(last.attempts, 1);
    assert.equal(last.thinking, "medium");
    assert.ok((last.durationMs ?? -1) >= 0);
    const next = await startSentinel(t, repo);
    Object.assign(next.context.modelRegistry, registry);
    await check(next, "new run\n");
    assert.deepEqual(attempts.slice(4), [preferred.id]);
  });

  nodeIt(
    "keeps the reviewer failure reasons after every candidate is permanently unavailable",
    async (t) => {
      const repo = initGitRepo(t);
      const { base, launch, context, beforeSettle } = await startSentinel(t, repo);
      const preferred = makeModel("anthropic", "claude-haiku-5-5");
      const fallback = makeModel("openai", "gpt-6-luna");
      const attempts: string[] = [];
      Object.assign(
        context.modelRegistry,
        makeStreamRegistry([preferred, fallback], async (model) => {
          attempts.push(model.id);
          return model.id === preferred.id
            ? {
                ...fakeAssistant("", "error", "Request failed"),
                diagnostics: [
                  { type: "error", timestamp: 0, error: { message: "err", code: 401 } },
                ],
              }
            : fakeAssistant("", "error", "invalid_grant: refresh token expired");
        }),
      );
      const check = async (content: string) => {
        fs.writeFileSync(path.join(repo, "edit.txt"), content);
        await beforeSettle(settleEvent, context);
      };
      await check("first\n");
      await check("second\n");
      assert.deepEqual(attempts, [preferred.id, fallback.id]);
      const checkpoints = readJudgeCheckpoints(base, launch.id);
      assert.equal(checkpoints.length, 2);
      for (const checkpoint of checkpoints) {
        assert.equal(checkpoint.outcome, "unavailable");
        assert.equal(checkpoint.failed?.length, 2);
        assert.match(JSON.stringify(checkpoint.failed), /401|unauthorized|Request failed/iu);
        assert.match(JSON.stringify(checkpoint.failed), /invalid_grant/u);
      }
      const unavailable = record(judgeUnavailable(base, launch.id));
      assert.match(String(unavailable.summary), /invalid_grant/u);
      assert.doesNotMatch(String(unavailable.summary), /No Overseer reviewer/u);
    },
  );

  nodeIt("snapshots only mutations in nested calls and background command starts", async (t) => {
    const repo = initGitRepo(t);
    const { turnEnd, context, toolResult } = await startSentinel(t, repo);
    const destination = initGitRepo(t);
    const spawn = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    try {
      const run = async (name: string, action: string, nested: boolean, ctx = context) => {
        const event = makeTurnEvent(nested ? "codemode" : name);
        const result = event.toolResults[0];
        assert.ok(result);
        if (nested) {
          result.nestedCalls = {
            complete: true,
            calls: [{ id: "t1/1", name, status: "ok", arguments: { action } }],
          };
        } else {
          event.message = {
            ...fakeAssistant(""),
            content: [{ type: "toolCall", id: result.toolCallId, name, arguments: { action } }],
          };
        }
        const input =
          name === "write_files"
            ? { files: [{ path: "created.txt" }] }
            : { action, command: "build" };
        if (name === "write_files") {
          fs.writeFileSync(path.join(repo, "created.txt"), "new file\n");
        }
        spawn.mock.resetCalls();
        await toolResult(
          { ...toolReceipt(name, input), ...(nested ? { parentToolCallId: "t1" } : {}) },
          ctx,
        );
        await turnEnd(event, ctx);
        return spawn.mock.calls.some(({ arguments: [cmd] }) => cmd === "git");
      };
      assert.equal(await run("read", "", true), false);
      for (const nested of [false, true]) {
        assert.equal(await run("background_command", "status", nested), false);
        assert.equal(await run("background_command", "cancel", nested), false);
        assert.equal(await run("background_command", "start", nested), true);
      }
      assert.equal(await run("write_files", "", true), true);
      const moved = { ...context, cwd: destination };
      assert.equal(await run("change_dir", "", true, moved), true);
      assert.equal(await run("change_dir", "", true, moved), false);
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });

  for (const response of ["note", "failure"] as const) {
    nodeIt(
      `does not revive a late ${response} or try fallback after off → on`,
      { timeout: 10_000 },
      async (t) => {
        const repo = initGitRepo(t);
        const { base, launch, context, beforeSettle, escFile } = await startSentinel(t, repo);
        const preferred = makeModel("anthropic", "claude-haiku-5-5");
        const fallback = makeModel("openai", "gpt-6-luna");
        const attempts: string[] = [];
        const started = Promise.withResolvers<AbortSignal>();
        const late = Promise.withResolvers<AssistantMessage>();
        Object.assign(
          context.modelRegistry,
          makeStreamRegistry([preferred, fallback], async (model, _prompt, signal) => {
            attempts.push(model.id);
            if (attempts.length === 1) {
              assert.ok(signal);
              started.resolve(signal);
              return late.promise;
            }
            return fakeAssistant('{"action":"ok","findings":[]}');
          }),
        );
        fs.writeFileSync(path.join(repo, "late.txt"), "changed line\n");
        const pending = Promise.resolve(beforeSettle(settleEvent, context));
        const signal = await started.promise;
        writeLiveOverseer(base, { enabled: false, judge: "auto" });
        await waitFor(() => signal.aborted, "live cancellation");
        writeLiveOverseer(base, { enabled: true, judge: "auto" });
        late.resolve(
          response === "failure"
            ? fakeAssistant("", "error", "Transient")
            : fakeAssistant(
                JSON.stringify({
                  action: "flag",
                  findings: [finding("late.txt", "changed line", false)],
                }),
              ),
        );
        await pending;
        assert.deepEqual(attempts, [preferred.id]);
        assert.deepEqual(readJudgeCheckpoints(base, launch.id), []);
        assert.deepEqual(readOverseerNotes(base, launch.id), []);
        assert.equal(fs.existsSync(escFile), false);
        await beforeSettle(settleEvent, context);
        assert.deepEqual(attempts, [preferred.id, preferred.id]);
        assert.equal(readJudgeCheckpoints(base, launch.id)[0]?.outcome, "ok");
      },
    );
  }

  nodeIt(
    "aborting a real Git clean filter kills its descendants and removes the temporary index",
    {
      skip: process.platform === "win32",
      timeout: 10_000,
    },
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-stop-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, { overseer: { enabled: true, judge: "off" } });
      const stop = new AbortController();
      const sentinel = new OverseerSentinel({
        base,
        signal: stop.signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stop.signal.aborted,
        queueCorrections: () => assert.fail("a stopped review cannot queue corrections"),
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());
      await sentinel.enter(native.pi, native.context);
      const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(beforeSettle !== undefined);

      const marker = path.join(repo, ".git", "git-filter-started");
      fs.writeFileSync(path.join(repo, ".git", "info", "attributes"), "src/app.ts filter=audit\n");
      execFileSync("git", ["config", "filter.audit.clean", "sh .git/audit-filter.sh"], {
        cwd: repo,
      });
      fs.writeFileSync(
        path.join(repo, ".git", "audit-filter.sh"),
        `#!/bin/sh
if [ -n "$GIT_INDEX_FILE" ]; then
  sleep 60 &
  printf '%s\\n%s\\n%s\\n' "$$" "$!" "$GIT_INDEX_FILE" > .git/git-filter-started.tmp
  mv .git/git-filter-started.tmp .git/git-filter-started
  wait
fi
cat
`,
      );
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 2;\n");
      const pending = Promise.resolve(beforeSettle(settleEvent, native.context));
      const live = (pid: number): boolean => {
        const status = readChildProcessStatus(pid);
        if (status === undefined || status.zombie === true) {
          return false;
        }
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if (hasErrorCode(error, "ESRCH")) {
            return false;
          }
          throw error;
        }
      };
      let helperPids: number[] = [];
      try {
        await waitFor(() => fs.existsSync(marker), "Git clean filter using the temporary index");
        const [filter, grandchild, index] = fs.readFileSync(marker, "utf8").trimEnd().split("\n");
        assert.ok(filter !== undefined && grandchild !== undefined && index !== undefined);
        helperPids = [Number(filter), Number(grandchild)];
        assert.ok(fs.existsSync(index));
        assert.ok(helperPids.every(live));

        stop.abort();

        assert.equal(await pending, undefined);
        await waitFor(
          () => helperPids.every((pid) => !live(pid)),
          "Git filter descendants exit",
          2_000,
        );
        assert.equal(fs.existsSync(path.dirname(index)), false);
        assert.equal(
          fs.existsSync(path.join(runDirectory(base, launch.id), "escalation.json")),
          false,
        );
      } finally {
        stop.abort();
        for (const pid of helperPids) {
          killIfPresent(pid);
        }
        await pending;
        execFileSync("git", ["config", "--unset", "filter.audit.clean"], { cwd: repo });
      }
      assert.deepEqual(await sentinel.changedFiles(native.pi, native.context), ["src/app.ts"]);
    },
  );

  nodeIt(
    "pauses once for early shape check on substantive edits, skips final_diff when unchanged, and discards pending completion notes on steer",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-sent-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "auto", structuralCheckpoints: true },
      });
      const corrections: unknown[] = [];
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: (cmds) => {
          corrections.push(...cmds);
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => {
          sentinel.attach(pi);
        },
      });
      t.after(async () => {
        await native.dispose();
      });

      await sentinel.enter(native.pi, native.context);
      const haiku = makeModel("cloudflare-ai-gateway", "claude-haiku-5-5", false);
      const prompts: string[] = [];
      const streamReg = makeStreamRegistry([haiku], async (_model, prompt) => {
        prompts.push(prompt);
        if (prompt.includes("retry-edit")) {
          return fakeAssistant("", "error", "Provider unavailable");
        }
        if (prompt.includes("Mid-run")) {
          return fakeAssistant(
            JSON.stringify({
              action: "flag",
              findings: [
                {
                  kind: "bug",
                  file: "src/app.ts",
                  excerpt: "export const a = 10;",
                  why: "Confirm the public return value.",
                  blocking: true,
                },
              ],
            }),
          );
        }
        return fakeAssistant(
          JSON.stringify({
            action: "flag",
            findings: [
              {
                kind: "invented_constraint",
                file: "src/follow.ts",
                excerpt: "export const extraTimeout = 9999;",
                why: "Unneeded timeout constant.",
                blocking: false,
              },
            ],
          }),
        );
      });
      Object.assign(native.context.modelRegistry, streamReg);

      const ext = native.extensions[0];
      const turnEnd = ext?.handlers.get("turn_end")?.[0];
      const beforeSettle = ext?.handlers.get("agent_before_settle")?.[0];
      assert.ok(turnEnd !== undefined && beforeSettle !== undefined);

      // Edit 2 files -> triggers early shape_check pause.
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 10;\n");
      fs.writeFileSync(path.join(repo, "src", "app.test.ts"), "assert.equal(a, 10);\n");

      const writeTurn = async (file: string) => {
        await native.session.extensionRunner.emitToolResult(toolReceipt("write", { path: file }));
        await turnEnd(makeTurnEvent("write"), native.context);
      };
      const shapePromise = writeTurn("src/app.ts");
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
      const esc = await waitForEscalation(escFile);
      assert.equal(esc.kind, "shape_check");
      assert.equal(checkpointKindLabel(esc), "early shape check");
      assert.equal(checkpointEvidenceLines(esc)[0]?.includes("Early shape check"), true);

      resolveActiveEscalation(base, launch, "approved");
      await shapePromise;
      assert.equal(
        read(
          path.join(runDirectory(base, launch.id), "escalation-resolution.json"),
          escalationResolutionSchema,
        )?.verdict,
        "approved",
      );

      // No new changes -> agent_before_settle does not double-pause!
      assert.equal(await beforeSettle(settleEvent, native.context), undefined);

      assert.equal(prompts.length, 1, "shape approval did not stand in for a skeptic verdict");
      for (let turn = 0; turn < 11; turn++) {
        fs.writeFileSync(path.join(repo, "README.md"), `Draft ${turn}\n`);
        await writeTurn("README.md");
      }
      assert.equal(prompts.length, 1);
      fs.writeFileSync(path.join(repo, "README.md"), "The app returns ten.\n");
      const midTurn = writeTurn("README.md");
      const midEsc = await waitForEscalation(escFile);
      assert.equal(midEsc.kind, "skeptic");
      assert.deepEqual(midEsc.changedFiles, ["README.md"]);
      assert.doesNotMatch(midEsc.diffExcerpt, /app\.ts|app\.test\.ts/u);
      const evidence = checkpointEvidenceLines(midEsc).join("\n");
      assert.match(evidence, /src\/app\.ts: "export const a = 10;"/u);
      const command = midEsc.intendedDiffCommand;
      assert.ok(command !== undefined && evidence.includes(command));
      const patch = execFileSync("git", command.split(" ").slice(1), {
        cwd: repo,
        encoding: "utf8",
      });
      assert.match(patch, /\+export const a = 10;/u);
      assert.match(patch, /\+The app returns ten/u);
      resolveActiveEscalation(base, launch, "approved");
      await midTurn;
      assert.equal(prompts.length, 2);
      const mid = prompts.at(-1);
      assert.ok(mid !== undefined);
      assert.match(mid, /Mid-run/u);
      assertScorecardContext(mid);
      assert.equal(mid.match(/^\+The app returns ten\.$/gmu)?.length, 1);
      assert.doesNotMatch(mid, /## Incremental review focus/u);

      // Save the note for completion while the final structural pause is still open.
      fs.writeFileSync(
        path.join(repo, "src", "follow.ts"),
        `export const extraTimeout = 9999;\n${"// reviewed implementation line\n".repeat(125)}`,
      );
      const finalPromise = Promise.resolve(beforeSettle(settleEvent, native.context));
      const finalEsc = await waitForEscalation(escFile);
      assert.equal(finalEsc.kind, "final_diff");
      assert.equal(finalEsc.since, "checkpoint");
      assert.deepEqual(finalEsc.changedFiles, ["src/follow.ts"]);
      assert.doesNotMatch(finalEsc.diffExcerpt, /app\.ts|app\.test\.ts/u);
      const final = prompts.at(-1);
      assert.ok(final !== undefined);
      assert.match(final, /At settlement/u);
      assertScorecardContext(final);
      assert.match(final, /#2 skeptic approved/u);
      assert.equal(final.match(/^\+export const extraTimeout/gmu)?.length, 1);
      assert.doesNotMatch(final, /## Incremental review focus/u);

      assert.deepEqual(readOverseerNotes(base, launch.id), []);
      const notes = readFinalNotes(base, launch.id);
      assert.equal(notes.length, 1);
      assert.equal(notes[0]?.findings[0]?.file, "src/follow.ts");

      resolveActiveEscalation(base, launch, "approved", {
        id: "cmd-steer-1",
        prompt: "Remove extraTimeout",
      });
      assert.deepEqual(await finalPromise, { continue: true });
      assert.deepEqual(readFinalNotes(base, launch.id), []);
      assert.equal(corrections.length, 1);

      assert.equal(readJudgeCheckpoints(base, launch.id).length, 3);
      assert.equal(judgeUnavailable(base, launch.id), undefined);
      assert.equal(
        inspectJudgeCheckpoints(base, launch.id, (n) => String(n)).lines[0]?.includes(
          "Overseer reviews",
        ),
        true,
      );

      // Steering left the flagged tree rejected; fixing and approving resets the line baseline.
      fs.writeFileSync(path.join(repo, "src", "follow.ts"), "export const fixed = true;\n");
      const approvedFinal = Promise.resolve(beforeSettle(settleEvent, native.context));
      assert.equal((await waitForEscalation(escFile)).kind, "final_diff");
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await approvedFinal, undefined);
      assert.deepEqual(readFinalNotes(base, launch.id), []);

      // The approved large focus is no longer the line baseline. An unavailable reviewer
      // consumes its attempt, but never stands in for a verdict at settlement.
      const beforeRetry = 4;
      assert.equal(prompts.length, beforeRetry);
      for (let turn = 1; turn <= 15; turn++) {
        fs.writeFileSync(path.join(repo, "retry-edit.md"), `Small edit ${turn}\n`);
        await writeTurn("retry-edit.md");
        assert.equal(
          prompts.length,
          beforeRetry + 2 * Math.floor(turn / 12),
          `attempt cadence on turn ${turn}`,
        );
      }
      assert.ok(judgeUnavailable(base, launch.id) !== undefined);
      const retrySettle = Promise.resolve(beforeSettle(settleEvent, native.context));
      assert.equal((await waitForEscalation(escFile)).kind, "final_diff");
      assert.equal(
        prompts.length,
        beforeRetry + 4,
        "settlement retried despite the recent failed attempt",
      );
      resolveActiveEscalation(base, launch, "approved");
      await retrySettle;
    },
  );

  nodeIt(
    "recomputes a stacked PR after a restack and does not judge a merge conflict",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]): string =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("branch", "stack-base");
      git("switch", "-qc", "loader");
      git("config", "branch.loader.gh-merge-base", "stack-base");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const loader = true;\n");
      git("commit", "-qam", "Implement loader");
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-stack-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "auto", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => assert.fail("unexpected steer"),
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());
      await sentinel.enter(native.pi, native.context);
      const requests: string[] = [];
      Object.assign(
        native.context.modelRegistry,
        makeStreamRegistry([makeModel("anthropic", "claude-haiku-5-5")], async (_model, prompt) => {
          requests.push(prompt);
          return fakeAssistant('{"action":"ok","findings":[]}');
        }),
      );
      const settle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(settle !== undefined);
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
      const checkpoint = async (): Promise<Escalation> => {
        const pending = Promise.resolve(settle(settleEvent, native.context));
        const notice = await waitForEscalation(escFile);
        resolveActiveEscalation(base, launch, "approved");
        await pending;
        return notice;
      };
      fs.writeFileSync(path.join(repo, "loader.md"), "Loader docs\n");
      assert.deepEqual((await checkpoint()).changedFiles, ["loader.md"]);
      git("switch", "-qc", "metal", "stack-base");
      fs.writeFileSync(path.join(repo, "metal-only.ts"), "Unrelated sibling\n");
      git("add", "metal-only.ts");
      git("commit", "-qm", "Add Metal sibling");
      git("switch", "-q", "loader");
      git("rebase", "--onto", "metal", "stack-base");
      git("config", "branch.loader.gh-merge-base", "metal");
      const stack = await checkpoint();
      assert.equal(stack.comparisonBase, `metal (${git("rev-parse", "metal")})`);
      assert.deepEqual(stack.changedFiles, ["loader.md", "src/app.ts"]);
      assert.match(requests[1] ?? "", /\+export const loader = true;/u);
      assert.match(requests[1] ?? "", /\+Loader docs/u);
      assert.doesNotMatch(requests[1] ?? "", /metal-only\.ts/u);

      git("switch", "-qc", "warmup", "metal");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const incoming = true;\n");
      git("commit", "-qam", "Conflicting parent change");
      git("switch", "-q", "loader");
      assert.throws(() => git("merge", "warmup"));
      const conflict = await checkpoint();
      assert.match(conflict.summary, /Intermediate worktree state: merge in progress/u);
      assert.doesNotMatch(conflict.diffExcerpt, /incoming/u);
      assert.equal(requests.length, 2, "no skeptic request for the conflicted merge");
      git("merge", "--abort");
      assert.equal(await settle(settleEvent, native.context), undefined);
    },
  );

  nodeIt(
    "does not pause mid-turn during conflict resolution, avoids settlement loops in intermediate states, and skips no-op commit amends",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]): string =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("branch", "stack-base");
      git("switch", "-qc", "feature");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 'feature';\n");
      git("commit", "-qam", "Feature edit");
      git("switch", "-qc", "incoming", "stack-base");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 'incoming';\n");
      git("commit", "-qam", "Incoming edit");
      git("switch", "-qc", "incoming-two", "stack-base");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 'incoming-two';\n");
      git("commit", "-qam", "Second incoming edit");
      git("switch", "-q", "feature");

      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-merge-loop-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "off", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => assert.fail("unexpected steer"),
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());
      await sentinel.enter(native.pi, native.context);
      const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
      const settle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(turnEnd !== undefined && settle !== undefined);
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");

      // Entering merge conflict and editing across multiple turns mid-run must not pause.
      assert.throws(() => git("merge", "incoming"));
      const resolver = await startSentinel(t, repo);
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      const inheritedReview = await trees.reviewActive(repo);
      assert.equal(shouldSkipFinalPause(inheritedReview, false, true), true);
      assert.equal(shouldSkipFinalPause(inheritedReview, true, true), false);
      const { snapshot } = inheritedReview;
      assert.equal(
        shouldSkipFinalPause(
          {
            ...inheritedReview,
            snapshot: { ...snapshot, intermediateKey: undefined },
          },
          false,
          true,
        ),
        false,
      );
      const rejected = { ...inheritedReview, snapshot: { ...snapshot, tree: "rejected" } };
      trees.markRejected(rejected);
      assert.equal(shouldSkipFinalPause(rejected, false, true), false);
      const runner = native.session.extensionRunner;
      await runner.emitToolResult(toolReceipt("bash", { command: "git merge incoming" }));
      await turnEnd(makeTurnEvent("bash"), native.context);
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 'merged';\n");
      await runner.emitToolResult(toolReceipt("apply_patch", { path: "src/app.ts" }));
      await turnEnd(makeTurnEvent("apply_patch"), native.context);
      assert.equal(fs.existsSync(escFile), false);

      let done = false;
      const inherited = Promise.resolve(
        resolver.beforeSettle(settleEvent, resolver.context),
      ).finally(() => {
        done = true;
      });
      await waitFor(() => done || fs.existsSync(resolver.escFile), "inherited merge settlement");
      assert.equal(done, true, "a sibling can leave the original merge open");
      await inherited;

      // Settling while still in an unfinished merge pauses once, and approval suppresses a repeat loop.
      const settleConflict = Promise.resolve(settle(settleEvent, native.context));
      const conflictEsc = await waitForEscalation(escFile);
      assert.match(conflictEsc.summary, /Intermediate worktree state: merge in progress/u);
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settleConflict, undefined);
      assert.equal(await settle(settleEvent, native.context), undefined);

      // Resolving merge #1 and immediately hitting a distinct merge #2 conflict without an
      // intervening readable snapshot must pause again at settlement.
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 'merged-one';\n");
      git("add", "src/app.ts");
      git("commit", "-qm", "Resolve first merge");
      assert.throws(() => git("merge", "incoming-two"));
      const changedOperation = Promise.resolve(
        resolver.beforeSettle(settleEvent, resolver.context),
      );
      assert.equal((await waitForEscalation(resolver.escFile)).kind, "final_diff");
      resolveActiveEscalation(resolver.base, resolver.launch, "approved");
      await changedOperation;
      await runner.emitToolResult(toolReceipt("bash", { command: "git merge incoming-two" }));
      await turnEnd(makeTurnEvent("bash"), native.context);
      assert.equal(fs.existsSync(escFile), false);
      const settleSecondConflict = Promise.resolve(settle(settleEvent, native.context));
      const secondConflictEsc = await waitForEscalation(escFile);
      assert.match(secondConflictEsc.summary, /Intermediate worktree state: merge in progress/u);
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settleSecondConflict, undefined);

      // Resolving the merge restores normal readable diff review of the final resolved change.
      git("add", "src/app.ts");
      git("commit", "-qm", "Resolve merge conflict");
      const settleResolved = Promise.resolve(settle(settleEvent, native.context));
      const resolvedEsc = await waitForEscalation(escFile);
      assert.equal(resolvedEsc.kind, "final_diff");
      assert.deepEqual(resolvedEsc.changedFiles, ["src/app.ts"]);
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settleResolved, undefined);

      // Amending only the commit message (identical tree) must not trigger a redundant re-review.
      git("commit", "--amend", "-qm", "Resolve merge conflict cleanly");
      assert.equal(await settle(settleEvent, native.context), undefined);
    },
  );

  nodeIt(
    "pauses at most once mid-turn for a persistent non-intermediate unreadable snapshot",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-unreadable-once-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "off", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => assert.fail("unexpected steer"),
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());
      await sentinel.enter(native.pi, native.context);
      const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
      assert.ok(turnEnd !== undefined);
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");

      const blocker = path.join(base, "not-a-dir");
      fs.writeFileSync(blocker, "block");
      const prevObjDir = process.env.GIT_OBJECT_DIRECTORY;
      process.env.GIT_OBJECT_DIRECTORY = blocker;
      t.after(() => {
        if (prevObjDir === undefined) {
          delete process.env.GIT_OBJECT_DIRECTORY;
        } else {
          process.env.GIT_OBJECT_DIRECTORY = prevObjDir;
        }
      });

      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 1;\n");
      const edit = toolReceipt("write", { path: "src/app.ts" });
      await native.session.extensionRunner.emitToolResult(edit);
      const firstTurn = Promise.resolve(turnEnd(makeTurnEvent("write"), native.context));
      const firstEsc = await waitForEscalation(escFile);
      assert.deepEqual(firstEsc.changedFiles, [UNREADABLE_DIFF_MARKER]);
      resolveActiveEscalation(base, launch, "approved");
      await firstTurn;

      // Subsequent edit turns while still unreadable must not spam-pause.
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 2;\n");
      await native.session.extensionRunner.emitToolResult(edit);
      await turnEnd(makeTurnEvent("write"), native.context);
      assert.equal(fs.existsSync(escFile), false);
    },
  );
  nodeIt("skips shape_check and final_diff for readOnly runs", async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-ro-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { readOnly: true });
    const corrections: unknown[] = [];
    const sentinel = new OverseerSentinel({
      base,
      signal: new AbortController().signal,
      activeLaunch: () => launch,
      activeRunBaseline: () => new Set<string>(),
      isStopping: () => false,
      queueCorrections: (cmds) => {
        corrections.push(...cmds);
      },
    });
    const native = await createNativeSessionFixture({
      cwd: repo,
      agentDir: base,
      configure: (pi) => {
        sentinel.attach(pi);
      },
    });
    t.after(async () => {
      await native.dispose();
    });

    const ext = native.extensions[0];
    const turnEnd = ext?.handlers.get("turn_end")?.[0];
    const beforeSettle = ext?.handlers.get("agent_before_settle")?.[0];
    assert.ok(turnEnd !== undefined && beforeSettle !== undefined);

    fs.writeFileSync(path.join(repo, "src", "app.ts"), "changed\n");
    fs.writeFileSync(path.join(repo, "src", "b.ts"), "changed\n");

    await turnEnd(makeTurnEvent("bash"), native.context);
    assert.equal(await beforeSettle(settleEvent, native.context), undefined);
    assert.equal(corrections.length, 0);
    assert.equal(fs.existsSync(path.join(runDirectory(base, launch.id), "escalation.json")), false);
  });

  nodeIt(
    "fails closed when a snapshot tree is pruned and recovers once the parent approves",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-prune-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      // Dirty working tree before session_start so baseline write-tree creates an unreferenced tree object.
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 2;\n");
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "off", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => {
          throw new Error("no corrections expected");
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => {
          sentinel.attach(pi);
        },
      });
      t.after(async () => {
        await native.dispose();
      });

      await sentinel.enter(native.pi, native.context);
      const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(beforeSettle !== undefined);

      // Edit file and prune the unreferenced baseline tree object written at session_start.
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 42;\n");
      execFileSync("git", ["prune", "--expire=now"], { cwd: repo });

      const settlePromise = Promise.resolve(beforeSettle(settleEvent, native.context));
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
      const esc = await waitForEscalation(escFile);
      assert.equal(esc.kind, "final_diff");
      assert.deepEqual(esc.changedFiles, [UNREADABLE_DIFF_MARKER]);
      assert.match(esc.summary, /diff is unavailable/u);

      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settlePromise, undefined);
      // After approval advances lastSeen to the fresh readable tree, an unchanged settle does not pause again.
      assert.equal(await beforeSettle(settleEvent, native.context), undefined);
    },
  );

  nodeIt(
    "recovers after a transient unreadable captureSnapshot without poisoning lastSeen",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-transient-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "off", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => {
          throw new Error("no corrections expected");
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => {
          sentinel.attach(pi);
        },
      });
      t.after(async () => {
        await native.dispose();
      });

      await sentinel.enter(native.pi, native.context);
      const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(beforeSettle !== undefined);

      // Force a single transient write-tree failure via GIT_OBJECT_DIRECTORY pointing at a file.
      const blocker = path.join(base, "not-a-dir");
      fs.writeFileSync(blocker, "block");
      const prevObjDir = process.env.GIT_OBJECT_DIRECTORY;
      process.env.GIT_OBJECT_DIRECTORY = blocker;
      t.after(() => {
        if (prevObjDir === undefined) {
          delete process.env.GIT_OBJECT_DIRECTORY;
        } else {
          process.env.GIT_OBJECT_DIRECTORY = prevObjDir;
        }
      });

      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 99;\n");
      const settlePromise = Promise.resolve(beforeSettle(settleEvent, native.context));
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
      const esc = await waitForEscalation(escFile);
      assert.equal(esc.kind, "final_diff");
      assert.deepEqual(esc.changedFiles, [UNREADABLE_DIFF_MARKER]);

      // Restore git before parent approves; applyAnswer re-captures a readable watermark.
      if (prevObjDir === undefined) {
        delete process.env.GIT_OBJECT_DIRECTORY;
      } else {
        process.env.GIT_OBJECT_DIRECTORY = prevObjDir;
      }
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settlePromise, undefined);
      assert.equal(await beforeSettle(settleEvent, native.context), undefined);
    },
  );

  nodeIt(
    "defaults structuralCheckpoints to false: skips shape_check and clean final_diff, pausing only on grounded blocking skeptic findings",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-default-mode-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, { overseer: { enabled: true, judge: "auto" } });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => {
          throw new Error("no corrections expected");
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());
      await sentinel.enter(native.pi, native.context);

      const haiku = makeModel("cloudflare-ai-gateway", "claude-haiku-5-5", false);
      let blockNext = false;
      let skepticCalls = 0;
      Object.assign(
        native.context.modelRegistry,
        makeStreamRegistry([haiku], async () => {
          skepticCalls += 1;
          if (blockNext) {
            return fakeAssistant(
              JSON.stringify({
                action: "flag",
                findings: [
                  {
                    kind: "bug",
                    file: "src/app.ts",
                    excerpt: "export const a = 999;",
                    why: "Blocking regression in default mode.",
                    blocking: true,
                  },
                ],
              }),
            );
          }
          return fakeAssistant(
            JSON.stringify({
              action: "flag",
              findings: [
                {
                  kind: "invented_constraint",
                  file: "src/app.ts",
                  excerpt: "export const a = 2;",
                  why: "Non-blocking note only.",
                  blocking: false,
                },
              ],
            }),
          );
        }),
      );

      const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
      const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(turnEnd !== undefined && beforeSettle !== undefined);
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");

      // First edit turn must NOT pause for shape_check.
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 2;\n");
      await native.session.extensionRunner.emitToolResult(
        toolReceipt("write", { path: "src/app.ts" }),
      );
      await turnEnd(makeTurnEvent("write"), native.context);
      assert.equal(fs.existsSync(escFile), false);

      // Settlement runs the skeptic, records the non-blocking note, and completes WITHOUT a final_diff pause.
      assert.equal(await beforeSettle(settleEvent, native.context), undefined);
      assert.equal(skepticCalls, 1);
      assert.equal(fs.existsSync(escFile), false);
      assert.deepEqual(readOverseerNotes(base, launch.id), []);
      assert.equal(readFinalNotes(base, launch.id).length, 1);

      // When the skeptic DOES report a grounded blocking finding at settlement, it pauses with kind: "skeptic".
      blockNext = true;
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 999;\n");
      const blockingSettle = Promise.resolve(beforeSettle(settleEvent, native.context));
      const esc = await waitForEscalation(escFile);
      assert.equal(esc.kind, "skeptic");
      assert.equal(esc.findings?.length, 1);
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await blockingSettle, undefined);
      assert.deepEqual(readFinalNotes(base, launch.id), []);
      assert.equal(skepticCalls, 2);
    },
  );

  nodeIt(
    "readOnly runs skip all git worktree snapshots while still pausing on 3 consecutive tool-error turns",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-ro-no-git-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        readOnly: true,
        overseer: { enabled: true, judge: "auto", structuralCheckpoints: true },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => {
          throw new Error("no corrections expected");
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());

      const spawn = t.mock.method(childProcess, "spawn");
      syncBuiltinESMExports();
      try {
        await sentinel.enter(native.pi, native.context);
        const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
        const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
        assert.ok(turnEnd !== undefined && beforeSettle !== undefined);

        const runner = native.session.extensionRunner;
        const input = { action: "start", command: "npm run check" };
        await runner.emitToolCall({
          type: "tool_call",
          toolName: "background_command",
          toolCallId: "t1",
          input,
        });
        await runner.emitToolResult({
          ...toolReceipt("background_command", input),
          details: { id: "job" },
        });
        await runner.emitToolResult(toolReceipt("change_dir", { path: repo }));
        await runner.emitMessageEnd({
          type: "message_end",
          message: {
            role: "custom",
            customType: "background-command-complete",
            details: { jobIds: ["job"] },
            content: "",
            display: false,
            timestamp: Date.now(),
          },
        });
        await turnEnd(makeErrorTurn(0), native.context);
        await turnEnd(makeErrorTurn(1), native.context);
        const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
        assert.equal(fs.existsSync(escFile), false);

        const pausePromise = Promise.resolve(turnEnd(makeErrorTurn(2), native.context));
        const esc = await waitForEscalation(escFile);
        assert.equal(esc.kind, "tool_errors");
        assert.equal(esc.toolErrorTurns?.length, 3);
        assert.deepEqual(esc.changedFiles, []);
        resolveActiveEscalation(base, launch, "approved");
        await pausePromise;

        assert.equal(await beforeSettle(settleEvent, native.context), undefined);
        assert.equal(await sentinel.changedFiles(native.pi, native.context), undefined);
        assert.equal(spawn.mock.calls.length, 0, "readOnly run must not spawn any git snapshots");
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );

  nodeIt(
    "live structuralCheckpoints overrides the launch and judgeUnavailableHint reflects the active mode",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-compat-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launchStructural = makeLaunch(base, repo, {
        id: "run-structural",
        overseer: { enabled: true, judge: "auto", structuralCheckpoints: true },
      });
      const launchDefault = makeLaunch(base, repo, {
        id: "run-default",
        overseer: { enabled: true, judge: "auto" },
      });

      // Explicit live structuralCheckpoints: false overrides launch.overseer.structuralCheckpoints: true.
      writeLiveOverseer(base, { enabled: true, judge: "auto", structuralCheckpoints: false });
      assert.equal(activeOverseer(base, launchStructural).structuralCheckpoints, false);

      // Verify judgeUnavailableHint text for both structuralCheckpoints: false and true.
      fs.rmSync(path.join(base, OVERSEER_STATE_FILE), { force: true });
      for (const launch of [launchDefault, launchStructural]) {
        const dir = runDirectory(base, launch.id);
        write(path.join(dir, "launch.json"), launch);
        write(path.join(dir, "result.json"), {
          id: launch.id,
          owner: launch.owner,
          status: "completed",
          endedAt: Date.now(),
        });
        write(path.join(dir, "judge-unavailable.json"), {
          at: Date.now(),
          summary: "all judge candidates timed out",
        });
      }
      const native = await createNativeSessionFixture({ cwd: repo, agentDir: base });
      t.after(() => native.dispose());
      const rec = notifications(native.context, base, launchDefault.owner);
      const byId = new Map(
        rec.notices.map((n) => [
          n.id,
          typeof n.message.content === "string" ? n.message.content : "",
        ]),
      );
      const defaultMsg = byId.get("run-default") ?? "";
      const structuralMsg = byId.get("run-structural") ?? "";
      assert.match(defaultMsg, /Structural checkpoints are disabled\./u);
      assert.doesNotMatch(defaultMsg, /Structural checkpoints still ran\./u);
      assert.match(structuralMsg, /Structural checkpoints still ran\./u);
    },
  );

  nodeIt(
    "keeps pre-ship unreadable-diff warning even when structuralCheckpoints is false, and OverseerController keeps structuralCheckpoints settings-driven",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-unreadable-default-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        overseer: { enabled: true, judge: "auto" },
      });
      let stopping = false;
      t.after(() => {
        stopping = true;
      });
      const sentinel = new OverseerSentinel({
        base,
        signal: new AbortController().signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        isStopping: () => stopping,
        queueCorrections: () => {
          throw new Error("no corrections expected");
        },
      });
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        configure: (pi) => sentinel.attach(pi),
      });
      t.after(() => native.dispose());

      // Dirty the working tree before enter() so baseline writes an unreferenced tree object that git prune removes.
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const unreadable = 0;\n");
      await sentinel.enter(native.pi, native.context);
      const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
      assert.ok(beforeSettle !== undefined);

      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const unreadable = 1;\n");
      execFileSync("git", ["prune", "--expire=now"], { cwd: repo });

      const settlePromise = Promise.resolve(beforeSettle(settleEvent, native.context));
      const escFile = path.join(runDirectory(base, launch.id), "escalation.json");
      const esc = await waitForEscalation(escFile);
      assert.equal(esc.kind, "final_diff");
      assert.deepEqual(esc.changedFiles, [UNREADABLE_DIFF_MARKER]);
      resolveActiveEscalation(base, launch, "approved");
      assert.equal(await settlePromise, undefined);

      // Toggling /overseer on must not freeze structuralCheckpoints into the session branch journal.
      const ctrlDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-settings-"));
      t.after(() => fs.rmSync(ctrlDir, { recursive: true, force: true }));
      const sessionsDir = path.join(ctrlDir, "sessions");
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      const initialManager = SessionManager.create(repo, sessionsDir);
      const sessionFile = initialManager.getSessionFile();
      assert.ok(sessionFile !== undefined);
      let ctrl1: OverseerController | undefined;
      const native1 = await createNativeSessionFixture({
        cwd: repo,
        agentDir: ctrlDir,
        sessionManager: initialManager,
        settings: { subagents: { overseer: { structuralCheckpoints: false } } },
        configure: (pi) => {
          ctrl1 = new OverseerController(pi, () => base);
          ctrl1.register();
        },
      });
      t.after(() => native1.dispose());
      const cmd1 = native1.extensions[0]?.commands.get("overseer");
      assert.ok(cmd1 !== undefined && ctrl1 !== undefined);
      await cmd1.handler("on", native1.session.extensionRunner.createCommandContext());
      await native1.session.prompt("Flush overseer entry to journal");
      const customEntries = native1.context.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom" && e.customType === "subagents-overseer");
      assert.equal(customEntries.length, 1);
      const savedData = customEntries[0]?.type === "custom" ? customEntries[0].data : undefined;
      assert.equal(
        typeof savedData === "object" && savedData !== null && "structuralCheckpoints" in savedData,
        false,
      );
      await native1.dispose();

      // Flipping structuralCheckpoints in settings takes effect when reopening the same session!
      const reopenedManager = SessionManager.open(sessionFile, sessionsDir, repo);
      let ctrl2: OverseerController | undefined;
      const native2 = await createNativeSessionFixture({
        cwd: repo,
        agentDir: ctrlDir,
        sessionManager: reopenedManager,
        settings: { subagents: { overseer: { structuralCheckpoints: true } } },
        configure: (pi) => {
          ctrl2 = new OverseerController(pi, () => base);
          ctrl2.register();
        },
      });
      t.after(() => native2.dispose());
      assert.ok(ctrl2 !== undefined);
      assert.equal(ctrl2.current.enabled, true);
      assert.equal(ctrl2.current.structuralCheckpoints, true);
    },
  );
});

function captureReviewPrompts(
  context: Awaited<ReturnType<typeof startSentinel>>["context"],
  findings: (prompt: string) => ReturnType<typeof finding>[] = () => [],
): string[] {
  const prompts: string[] = [];
  Object.assign(
    context.modelRegistry,
    makeStreamRegistry([makeModel("openai", "gpt-6-luna")], async (_model, prompt) => {
      prompts.push(prompt);
      const flags = findings(prompt);
      return fakeAssistant(
        JSON.stringify({ action: flags.length === 0 ? "ok" : "flag", findings: flags }),
      );
    }),
  );
  return prompts;
}

async function sharedCheckout(t: TestContext, writer: "sibling" | "parent" = "sibling") {
  const repo = initGitRepo(t);
  const child = await startSentinel(t, repo, { queueCorrections: () => undefined });
  const { base, launch, context, runner, turnEnd, beforeSettle } = child;
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  if (writer === "sibling") {
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
  }
  let index = 0;
  const run = async (
    input: { command: string } | { path: string; content: string },
    during?: () => Promise<void> | Promise<() => Promise<void>>,
  ) => {
    const toolName = "command" in input ? "bash" : "write";
    const toolCallId = `call-${++index}`;
    const call = { toolName, toolCallId, input };
    await runner.emitToolCall({ type: "tool_call", ...call });
    const after = await during?.();
    if ("command" in input) {
      execFileSync("bash", ["-c", input.command], { cwd: repo });
    } else {
      fs.writeFileSync(path.resolve(repo, input.path), input.content);
    }
    await after?.();
    await runner.emitToolResult({
      type: "tool_result",
      ...call,
      content: [],
      details: undefined,
      isError: false,
    });
    const turn = makeTurnEvent(toolName, toolCallId);
    turn.turnIndex = index - 1;
    turn.message = {
      ...fakeAssistant("", "toolUse"),
      content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: input }],
    };
    await turnEnd(turn, context);
  };
  return { ...child, repo, run, settle: () => beforeSettle(settleEvent, context) };
}

nodeIt("shared checkout counts only child lines toward the 400-line checkpoint", async (t) => {
  const { repo, context, run, settle } = await sharedCheckout(t);
  const prompts = captureReviewPrompts(context);
  const foreign = path.join(repo, "sibling.txt");
  fs.writeFileSync(foreign, "foreign work\n".repeat(500));
  await run({ path: "own.txt", content: "one line\n" });
  assert.equal(prompts.length, 0);
  await run({ path: "own.txt", content: "child work\n".repeat(400) });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /\+child work/u);
  await settle();
  assert.equal(prompts.length, 2, "mid-run review does not replace final review");
  fs.appendFileSync(foreign, "unrelated follow-up\n".repeat(500));
  await run({ command: "git status --short" });
  await settle();
  assert.equal(prompts.length, 2, "already-reviewed child work has not changed");
  assert.doesNotMatch(prompts.join("\n"), /sibling\.txt|foreign work/u);
});

nodeIt(
  "shared checkout counts 12 child mutations, not inspections between other writes",
  async (t) => {
    const { repo, context, run } = await sharedCheckout(t);
    const prompts = captureReviewPrompts(context);
    const edit = (n: number) => run({ path: "src/app.ts", content: `export const a = ${n};\n` });
    await edit(2);
    for (let i = 0; i < 11; i++) {
      fs.appendFileSync(path.join(repo, "other.txt"), "external edit\n");
      await run({ command: "git diff -- src/app.ts" });
    }
    assert.equal(prompts.length, 0);
    for (let n = 3; n <= 12; n++) {
      await edit(n);
    }
    assert.equal(prompts.length, 0);
    await edit(13);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /\+export const a = 13;/u);
    assert.doesNotMatch(prompts[0] ?? "", /other\.txt|external edit/u);
  },
);

nodeIt(
  "shared checkout keeps a steer unresolved through unrelated churn and reviews the shell fix",
  { timeout: 10_000 },
  async (t) => {
    const { repo, base, launch, context, run, settle, escFile } = await sharedCheckout(t);
    const blocker = finding("src/app.ts", "export const a = undefined;");
    const prompts = captureReviewPrompts(context, (prompt) =>
      prompt.includes(`+${blocker.excerpt}`) ? [blocker] : [],
    );
    const reject = async (id: string) => {
      const pending = settle();
      const pause = await waitForEscalation(escFile);
      resolveActiveEscalation(
        base,
        launch,
        "steered",
        { id, prompt: "Return a number." },
        pause.id,
      );
      assert.deepEqual(await pending, { continue: true });
      return pause;
    };
    const foreign = path.join(repo, "foreign.txt");
    fs.writeFileSync(foreign, "unrelated change\n");
    // Make the patch long enough to publish a command to inspect the complete diff.
    await run({
      path: blocker.file,
      content: `${blocker.excerpt}\n${"// implementation\n".repeat(200)}`,
    });
    const first = await reject("fix");
    assert.equal(first.kind, "skeptic");

    fs.appendFileSync(foreign, "more outside work\n");
    await run({ command: "git diff -- src/app.ts" });
    await run({ path: path.join(base, "scratch.txt"), content: "notes\n" });
    fs.appendFileSync(foreign, "before settlement\n");
    const again = await reject("still-broken");
    assert.equal(prompts.length, 1);
    assert.equal(again.kind, "final_diff");
    assert.equal(again.diffDigest, first.diffDigest);
    assert.equal(again.diffExcerpt, first.diffExcerpt);
    assert.deepEqual(first.changedFiles, [blocker.file]);
    assert.equal(first.stat, "201\t1\tsrc/app.ts");
    assert.ok(first.diffCommand !== undefined);
    const patch = execFileSync("sh", ["-c", first.diffCommand], { cwd: repo, encoding: "utf8" });
    assert.match(first.diffExcerpt, /\+export const a = undefined;/u);
    assert.ok(patch.startsWith(first.diffExcerpt));
    assert.doesNotMatch(patch, /foreign\.txt|unrelated change/u);

    fs.appendFileSync(path.join(repo, blocker.file), "// another writer\n");
    await run({ command: "git diff -- src/app.ts" });
    const samePath = await reject("same-path");
    assert.equal(prompts.length, 1);
    assert.equal(samePath.kind, "final_diff");
    assert.deepEqual(samePath.findings, first.findings);
    assert.equal(samePath.diffDigest, first.diffDigest);
    assert.equal(samePath.diffCommand, first.diffCommand);

    await run({ command: "printf 'export const a = 42;\\n' > src/app.ts" });
    assert.equal(await settle(), undefined);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /#1 skeptic steered.*src\/app\.ts/u);
    assert.match(prompts[1] ?? "", /\+export const a = 42;/u);
    assert.doesNotMatch(prompts.join("\n"), /foreign\.txt|unrelated change|more outside work/u);
  },
);

async function parentCheckout(t: TestContext) {
  const child = await sharedCheckout(t, "parent");
  const { repo, base } = child;
  const parent = await createNativeSessionFixture({
    cwd: repo,
    agentDir: base,
    settings: { subagents: { overseer: { enabled: true } } },
    configure: (pi) => new OverseerController(pi, () => base).register(),
  });
  t.after(parent.dispose);
  const runner = parent.session.extensionRunner;
  const beginParent = async (command: string, exit = 0) => {
    const call = { toolName: "bash", toolCallId: "parent-shell", input: { command } };
    await runner.emitToolCall({ type: "tool_call", ...call });
    const result = childProcess.spawnSync("bash", ["-c", command], { cwd: repo });
    assert.equal(result.status, exit);
    return async () => {
      await runner.emitToolResult({
        ...toolReceipt("bash", call.input),
        ...call,
        isError: result.status !== 0,
      });
    };
  };
  return { ...child, parentRunner: runner, beginParent };
}

nodeIt("shared checkout scopes a child during an opaque parent generator", async (t) => {
  const { repo, context, run, settle, changedFiles, beginParent } = await parentCheckout(t);
  const prompts = captureReviewPrompts(context);
  await run({ command: "git status --short" });
  const generate = await beginParent(
    `node -e 'require("node:fs").writeFileSync("output.txt", "generated\\n".repeat(500))'`,
  );
  assert.equal(fs.readFileSync(path.join(repo, "output.txt"), "utf8"), "generated\n".repeat(500));
  await run({ command: "printf 'child edit\\n' > child.txt" });
  assert.equal(prompts.length, 0);
  await generate();
  await settle();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /\+child edit/u);
  assert.doesNotMatch(prompts[0] ?? "", /output\.txt/u);
  assert.deepEqual(await changedFiles(repo), ["child.txt"]);
});

const opaqueWrite = `node -e 'require("node:fs").writeFileSync("src/app.ts", "child edit\\n")'`;
const opaqueRead = `node -e 'require("node:fs").readFileSync("src/app.ts")'`;

nodeIt(
  "an overlapping first edit cannot excuse a terminal edit after the shell finished",
  async (t) => {
    const { context, repo, run, settle, changedFiles, beginParent } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    const pending: (() => Promise<void>)[] = [];
    await run({ command: opaqueRead }, async () => {
      pending.push(await beginParent("printf 'parent first\\n' > src/app.ts"));
    });
    for (const finish of pending) {
      await finish();
    }
    const append = await beginParent("printf 'parent second\\n' >> src/app.ts");
    await append();
    await settle();
    assert.match(prompts[0] ?? "", /\+parent first/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);
  },
);

for (const interrupted of [false, true]) {
  nodeIt(
    `shared shell ${interrupted ? "retains interrupted" : "excludes uninterrupted"} sibling edit chains`,
    async (t) => {
      const { repo, base, context, run, settle, changedFiles } = await sharedCheckout(t);
      const prompts = captureReviewPrompts(context);
      const sibling = makeLaunch(base, repo, { id: "sibling" });
      const peer = new ReviewWorktrees([], t.signal, { base, launch: sibling });
      const file = "src/app.ts";
      const edit = async (content: string) => {
        const input = { path: file, content };
        await peer.beginMutation(
          { type: "tool_call", toolName: "write", toolCallId: "t1", input },
          repo,
        );
        fs.writeFileSync(path.join(repo, file), content);
        await peer.markActiveTouched(toolReceipt("write", input));
      };
      const spawn = t.mock.method(childProcess, "spawn");
      syncBuiltinESMExports();
      try {
        await run({ command: opaqueRead }, async () => {
          // Neither endpoint has the shell's exact tree ID, but the path still matches.
          if (!interrupted) {
            fs.writeFileSync(path.join(repo, "other.ts"), "unrelated\n");
          }
          await edit("sibling one\n");
          fs.writeFileSync(path.join(repo, interrupted ? file : "other.ts"), "third writer\n");
          await edit(interrupted ? "third writer\nsibling two\n" : "sibling two\n");
          if (!interrupted) {
            fs.unlinkSync(path.join(repo, "other.ts"));
          }
          spawn.mock.resetCalls();
        });
        if (!interrupted) {
          const checks = spawn.mock.calls.filter(
            ({ arguments: [, args] }) =>
              args.includes("--name-only") && args.includes(`:(top,literal)${file}`),
          );
          assert.equal(checks.length, 2, "one final comparison and one matching oldest start");
        }
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
      await settle();
      assert.deepEqual(await changedFiles(repo), interrupted ? [file] : undefined);
      assert.equal(prompts.length, interrupted ? 1 : 0);
      if (interrupted) {
        assert.match(prompts[0] ?? "", /\+third writer/u);
      }
    },
  );
}

nodeIt("shared shell excludes a long uninterrupted sibling edit chain", async (t) => {
  const { repo, base, context, run, settle, changedFiles } = await sharedCheckout(t);
  const prompts = captureReviewPrompts(context);
  const sibling = makeLaunch(base, repo, { id: "sibling" });
  const peer = new ReviewWorktrees([], t.signal, { base, launch: sibling });
  const file = "src/app.ts";
  await run({ command: opaqueRead }, async () => {
    for (let index = 1; index <= 34; index += 1) {
      const input = { path: file, content: `sibling ${index}\n` };
      await peer.beginMutation(
        { type: "tool_call", toolName: "write", toolCallId: "t1", input },
        repo,
      );
      fs.writeFileSync(path.join(repo, file), input.content);
      await peer.markActiveTouched(toolReceipt("write", input));
    }
  });
  await settle();
  assert.equal(await changedFiles(repo), undefined);
  assert.equal(prompts.length, 0);
});

function failFirstWriteTree(t: TestContext, onCapture: () => void) {
  const { spawn } = childProcess;
  let failed = false;
  const mock = t.mock.method(
    childProcess,
    "spawn",
    (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
      if (command === "git" && args.includes("write-tree")) {
        onCapture();
        if (!failed) {
          failed = true;
          return spawn(command, ["--invalid-option"], options);
        }
      }
      return spawn(command, args, options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

nodeIt("records shell observation after the successful snapshot, including a retry", async (t) => {
  const repo = initGitRepo(t);
  const trees = new ReviewWorktrees([], t.signal);
  const checkout = await trees.select(repo);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  failFirstWriteTree(t, () => t.mock.timers.tick(10));
  for (const [file, observed] of [
    ["first.ts", 1020],
    ["next.ts", 1030],
  ] as const) {
    fs.writeFileSync(path.join(repo, file), "generated\n");
    await trees.markActiveTouched(toolReceipt("bash", { command: "npm run generate" }));
    assert.equal(checkout.shellWindows.get(file)?.firstObserved, observed);
    assert.equal(checkout.unattributed, false);
  }
});

nodeIt(
  "stopping during an unreadable snapshot retry propagates the exact stop reason",
  async (t) => {
    const repo = initGitRepo(t);
    const stop = new AbortController();
    const trees = new ReviewWorktrees([], stop.signal);
    await trees.select(repo);
    fs.writeFileSync(path.join(repo, "dirty.ts"), "dirty\n");
    failFirstWriteTree(t, () => undefined);
    const { setTimeout } = timers;
    const reason = new Error("stopping");
    const timer = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
      const waiting = setTimeout(...args);
      if (args[0] === 100) {
        stop.abort(reason);
      }
      return waiting;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        trees.beginMutation(
          {
            type: "tool_call",
            toolName: "bash",
            toolCallId: "job",
            input: { command: "npm run check" },
          },
          repo,
        ),
        (error) => error === reason,
      );
    } finally {
      timer.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeIt(
  "a single failed attribution diff retries without leaking later sibling edits",
  async (t) => {
    const { repo, run, context, settle, changedFiles } = await sharedCheckout(t);
    const prompts = captureReviewPrompts(context);
    const { spawn } = childProcess;
    let comparisons = 0;
    const mock = t.mock.method(
      childProcess,
      "spawn",
      (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
        if (command === "git" && args.includes("--name-only") && ++comparisons === 1) {
          // Another lane writes after the shell's snapshot, before its diff can be retried.
          fs.writeFileSync(path.join(repo, "other.ts"), "sibling edit\n");
          return spawn(command, ["--invalid-option"], options);
        }
        return spawn(command, args, options);
      },
    );
    syncBuiltinESMExports();
    try {
      await run({ command: `node -e 'require("node:fs").writeFileSync("own.ts", "own edit\\n")'` });
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(comparisons >= 2);
    await settle();
    assert.deepEqual(await changedFiles(repo), ["own.ts"]);
    assert.match(prompts[0] ?? "", /Files observed changing during shell turns \(own\.ts\)/u);
    assert.doesNotMatch(prompts[0] ?? "", /other\.ts|\+sibling edit/u);
  },
);

nodeIt(
  "shared checkout compares each file's starting contents before excluding a parent append",
  async (t) => {
    const { repo, context, run, settle, changedFiles, beginParent } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    // Parent samples the child's new contents before the child tool returns.
    await run({ command: opaqueWrite }, async () => async () => {
      const finish = await beginParent(
        "printf '// parent comment\\n' >> src/app.ts && echo parent > other.ts",
      );
      await finish();
    });
    await settle();
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.doesNotMatch(prompts[0] ?? "", /other\.ts/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);
  },
);

for (const [writer, command, reread] of [
  ["a verified redirect", "printf 'child edit\\n' > src/app.ts", false],
  ["an opaque write", opaqueWrite, false],
  ["an opaque write followed by a read", opaqueWrite, true],
] as const) {
  nodeIt(`shared checkout keeps ${writer} after a later parent append`, async (t) => {
    const { repo, context, run, settle, changedFiles, beginParent } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    await run({ command });
    const append = () => beginParent("printf '// parent comment\\n' >> src/app.ts");
    if (reread) {
      await run({ command: opaqueRead }, append);
    } else {
      const finish = await append();
      await finish();
    }
    await settle();
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);
  });
}

for (const [command, exit] of [
  ["test -f src/app.ts || echo skipped > src/app.ts", 0],
  ["false && echo skipped > src/app.ts", 1],
  ["exit 0 && echo skipped > src/app.ts", 0],
  ["touch src/app.ts", 0],
  ["printf '' >> src/app.ts", 0],
  ["printf parent > src/app.ts", 0],
  ["printf 'child edit\\n' > src/app.ts && printf parent > ./src/app.ts", 0],
] as const) {
  nodeIt(`shared checkout keeps opaque child edits across parent ${command}`, async (t) => {
    const { repo, context, run, settle, changedFiles, beginParent } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    // Parent runs first, then the child writes before the parent reports its result.
    await run({ command: opaqueWrite }, () => beginParent(command, exit));
    assert.equal(fs.readFileSync(path.join(repo, "src/app.ts"), "utf8"), "child edit\n");
    await settle();
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);
  });
}

nodeIt(
  "a sibling appending to an inferred path cannot erase a shared rejection or repeat its judge",
  { timeout: 10_000 },
  async (t) => {
    const { repo, base, launch, context, run, settle, escFile, changedFiles } =
      await sharedCheckout(t);
    const blocker = finding("src/app.ts", "export const a = undefined;");
    const prompts = captureReviewPrompts(context, () => [blocker]);
    await run({ command: `printf '%s\\n' '${blocker.excerpt}' > src/app*.ts` });
    const first = settle();
    const pause = await waitForEscalation(escFile);
    assert.equal(pause.kind, "skeptic");
    resolveActiveEscalation(base, launch, "steered", { id: "fix", prompt: "Fix it." }, pause.id);
    assert.deepEqual(await first, { continue: true });

    const sibling = makeLaunch(base, repo, { id: "sibling" });
    const peer = new ReviewWorktrees([], new AbortController().signal, { base, launch: sibling });
    await peer.select(repo);
    const content = `${blocker.excerpt}\n// another writer\n`;
    fs.writeFileSync(path.join(repo, blocker.file), content);
    await peer.markActiveTouched(toolReceipt("write", { path: blocker.file, content }));
    let settled = false;
    const pending = Promise.resolve(settle()).finally(() => {
      settled = true;
    });
    await waitFor(() => settled || fs.existsSync(escFile), "settlement or repeated pause");
    assert.equal(settled, false);
    const repeated = await waitForEscalation(escFile);
    assert.equal(repeated.kind, "final_diff");
    assert.deepEqual(repeated.changedFiles, [blocker.file]);
    assert.deepEqual(repeated.findings, pause.findings);
    assert.equal(repeated.diffExcerpt, pause.diffExcerpt);
    resolveActiveEscalation(base, launch, "approved", undefined, repeated.id);
    await pending;
    await settle();
    assert.equal(prompts.length, 1);
    assert.deepEqual(await changedFiles(repo), [blocker.file]);
    execFileSync("git", ["restore", "--", blocker.file], { cwd: repo });
    assert.equal(await changedFiles(repo), undefined, "the approved work has since been reverted");
  },
);

for (const [action, command] of [
  ["read", opaqueRead],
  ["empty append", "printf '' >> src/app.ts"],
] as const) {
  nodeIt(
    `shared checkout excludes a matching parent redirect during a child ${action}`,
    async (t) => {
      const { repo, context, run, settle, changedFiles, beginParent } = await parentCheckout(t);
      const prompts = captureReviewPrompts(context);
      await run({ command }, () => beginParent("printf '%s\\n' 'parent edit' > src/app.ts"));
      assert.equal(fs.readFileSync(path.join(repo, "src/app.ts"), "utf8"), "parent edit\n");
      await settle();
      assert.equal(prompts.length, 0);
      assert.equal(await changedFiles(repo), undefined);
    },
  );
}

for (const overwrite of [false, true]) {
  nodeIt(
    `shared checkout verifies the native parent patch before excluding a child ${overwrite ? "rewrite" : "read"}`,
    async (t) => {
      const { repo, context, run, settle, changedFiles, parentRunner } = await parentCheckout(t);
      const prompts = captureReviewPrompts(context);
      const file = "src/app.ts";
      const command = overwrite ? opaqueWrite : opaqueRead;
      await run({ command }, async () => {
        const input = {
          path: file,
          edits: [{ oldText: "export const a = 1;\n", newText: "parent" }],
        };
        const call = { toolName: "edit" as const, toolCallId: "parent-edit", input };
        await parentRunner.emitToolCall({ type: "tool_call", ...call });
        const result = await createEditTool(repo).execute(call.toolCallId, input);
        return async () => {
          await parentRunner.emitToolResult({
            type: "tool_result",
            ...call,
            ...result,
            isError: false,
          });
        };
      });
      await settle();
      assert.equal(prompts.length, overwrite ? 1 : 0);
      assert.deepEqual(await changedFiles(repo), overwrite ? [file] : undefined);
    },
  );
}

nodeIt(
  "a partial parent write excludes only the files that still match its submitted contents",
  async (t) => {
    const { repo, context, run, settle, changedFiles, parentRunner } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    const files = [
      { path: "src/app.ts", content: "parent version\n", mode: "replace" },
      { path: "other.ts", content: "other parent edit\n", mode: "create" },
      { path: "missing.ts", content: "never written\n", mode: "replace" },
    ];
    await run(
      { command: `node -e 'require("node:fs").appendFileSync("src/app.ts", "child edit\\n")'` },
      async () => {
        const call = { toolName: "write_files", toolCallId: "multi", input: { files } };
        await parentRunner.emitToolCall({ type: "tool_call", ...call });
        for (const file of files.slice(0, 2)) {
          fs.writeFileSync(path.join(repo, file.path), file.content);
        }
        return async () => {
          await parentRunner.emitToolResult({
            ...toolReceipt("write_files", call.input),
            ...call,
            details: { modifiedFiles: ["src/app.ts", "other.ts"] },
            isError: true,
          });
        };
      },
    );
    await settle();
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.doesNotMatch(prompts[0] ?? "", /other parent edit/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);
  },
);

nodeIt(
  "shared checkout separates parent writes during codegen from later child rewrites",
  async (t) => {
    const { repo, base, context, run, settle, parentRunner: runner } = await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    const generator = path.join(base, "generate.sh");
    fs.writeFileSync(generator, "printf 'generated data\\n' > output.txt\n");
    await run({ command: `bash "${generator}"` }, async () => {
      const input = { path: "parent.txt", content: "parent output\n".repeat(500) };
      const call = { toolName: "write", toolCallId: "parent-write", input };
      await runner.emitToolCall({ type: "tool_call", ...call });
      fs.writeFileSync(path.join(repo, input.path), input.content);
      await runner.emitToolResult({
        type: "tool_result",
        ...call,
        content: [],
        details: undefined,
        isError: false,
      });
    });
    assert.equal(prompts.length, 0, "parent lines must not trigger a child review");
    await settle();
    assert.match(prompts[0] ?? "", /\+generated data/u);
    assert.doesNotMatch(prompts[0] ?? "", /parent\.txt|parent output/u);
    await run({ command: "printf 'child rewrite\\n' > parent.txt" });
    await settle();
    assert.match(prompts[1] ?? "", /\+child rewrite/u);
  },
);

nodeIt(
  "shared checkout reviews scope both patches to successful edits and skip sibling-only changes",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, toolResult, beforeSettle } = await startSentinel(
      t,
      path.join(repo, "src"),
    );
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    const prompts = captureReviewPrompts(context);
    const edit = async (
      toolName: string,
      input: Record<string, unknown>,
      details?: unknown,
      isError = false,
    ) =>
      toolResult(
        {
          type: "tool_result",
          toolName,
          toolCallId: toolName,
          input,
          content: [],
          details,
          isError,
        },
        context,
      );
    const siblingPath = path.join(repo, "sibling.ts");
    fs.writeFileSync(siblingPath, "foreign change\n");
    await edit("write", { path: "../sibling.ts" }, undefined, true);
    await edit("replace_text", { files: [{ path: "../sibling.ts" }], preview: true });
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 0);

    const names = ["first.ts", "second file.ts", "third.ts", "fourth.ts", "fifth.ts"];
    for (const name of names) {
      fs.writeFileSync(path.join(repo, "src", name), `owned ${name}\n`);
    }
    await edit("edit", { path: "./first.ts" });
    await edit("write", { path: path.join(repo, "src", "second file.ts") });
    await edit("replace_text", { files: [{ path: "third.ts" }] });
    await edit("write_files", {}, { modifiedFiles: ["fourth.ts"] });
    await edit("apply_patch", {
      input: "*** Begin Patch\n*** Add File: fifth.ts\n+owned fifth.ts\n*** End Patch",
    });
    write(path.join(runDirectory(base, sibling.id), "result.json"), {
      id: sibling.id,
      owner: sibling.owner,
      status: "completed",
      endedAt: launch.createdAt + 1,
    });
    await beforeSettle(settleEvent, context);
    const scoped = prompts[0] ?? "";
    assert.match(scoped, /Shared worktree: diff is scoped to the 5 file/u);
    assert.doesNotMatch(scoped, /sibling\.ts|foreign change/u);
    for (const name of names) {
      assert.ok(scoped.includes(`diff --git a/src/${name} b/src/${name}\n`), name);
      assert.ok(scoped.includes(`+owned ${name}\n`), name);
      fs.rmSync(path.join(repo, "src", name));
    }
    fs.writeFileSync(siblingPath, "only sibling changed\n");
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 1);
  },
);

nodeIt(
  "shared reviews distinguish confirmed edits from codegen and concurrent sibling writes during shell turns",
  async (t) => {
    const { repo, context, run, settle } = await sharedCheckout(t);
    const prompts = captureReviewPrompts(context);

    // The sibling's file also matches the child's path if Git interprets it as a glob.
    fs.writeFileSync(path.join(repo, "a1.ts"), "sibling edit\n");
    await run({ path: "own.ts", content: "confirmed change\n" });
    await run({ path: "a[1].ts", content: "explicit edit\n" });
    fs.writeFileSync(path.join(repo, "concurrent.ts"), "other child\n");
    await run({ command: "node --version" });
    const codegen = "require('node:fs').writeFileSync('generated.txt', 'generated content\\n')";
    await run({ command: `node -e "${codegen}"` });
    await settle();

    const prompt = prompts[0] ?? "";
    assert.match(prompt, /## Changed files\na\[1\]\.ts, generated\.txt, own\.ts\n/u);
    assert.match(prompt, /confirmed edits by this child: own\.ts, a\[1\]\.ts\. /u);
    assert.match(
      prompt,
      /shell turns \(generated\.txt\) may include concurrent sibling edits; ignore unrelated changes/u,
    );
    assert.doesNotMatch(prompt, /concurrent\.ts|\+other child/u);
    assert.match(prompt, /\+explicit edit/u);
    assert.match(prompt, /\+generated content/u);
    assert.doesNotMatch(prompt, /a1\.ts|\+sibling edit/u);

    await run({ path: "generated.txt", content: "generated content\nmanual correction\n" });
    await run({ command: "printf 'formatted\\n' >> own.ts" });
    await settle();
    const updated = prompts[1] ?? "";
    assert.match(updated, /diff is scoped to the 3 file/u);
    assert.match(updated, /## Changed files\na\[1\]\.ts, generated\.txt, own\.ts\n/u);
    assert.doesNotMatch(updated, /concurrent\.ts|\+other child/u);
  },
);

nodeIt("a later sibling's PR-base review excludes edits made before it launched", async (t) => {
  const repo = initGitRepo(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("switch", "-qc", "feature");
  git("config", "branch.feature.gh-merge-base", "HEAD");
  const { base, launch, context, toolResult, turnEnd } = await startSentinel(t, repo);
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  fs.writeFileSync(path.join(repo, "first.ts"), "first child's edit\n");
  await toolResult(
    {
      type: "tool_result",
      toolCallId: "first",
      toolName: "write",
      input: { path: "first.ts", content: "first child's edit\n" },
      content: [],
      details: undefined,
      isError: false,
    },
    context,
  );
  await turnEnd(makeTurnEvent("write"), context);

  const later = makeLaunch(base, repo, { id: "later" });
  write(path.join(runDirectory(base, later.id), "launch.json"), later);
  const { signal } = new AbortController();
  const trees = new ReviewWorktrees([], signal, { base, launch: later });
  await trees.select(repo);
  fs.writeFileSync(path.join(repo, "later.ts"), "later child's edit\n");
  await trees.markActiveTouched(toolReceipt("write", { path: "later.ts" }));
  const review = await trees.reviewActive(repo);
  assert.deepEqual(review.full.files, ["later.ts"]);
  const evidence = skepticEvidence(review);
  assert.deepEqual(evidence.changedFiles, ["later.ts"]);
  assert.match(evidence.diff, /\+later child's edit/u);
  assert.doesNotMatch(evidence.diff, /first\.ts|first child's edit/u);
});

nodeIt("delete and move editor receipts record both verified paths", async (t) => {
  const repo = initGitRepo(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "move.ts"), "move content\n");
  fs.writeFileSync(path.join(repo, "src", "image.bin"), Buffer.from([0, 255, 1, 2]));
  git("add", ".");
  git("commit", "-q", "-m", "fixtures");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-receipts-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const launch = makeLaunch(base, repo, { id: "receipts" });
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch });
  await trees.select(repo);
  fs.rmSync(path.join(repo, "src", "app.ts"));
  fs.renameSync(path.join(repo, "src", "move.ts"), path.join(repo, "src", "moved.ts"));
  fs.renameSync(path.join(repo, "src", "image.bin"), path.join(repo, "src", "moved.bin"));
  await trees.markActiveTouched({
    type: "tool_result",
    toolName: "apply_patch",
    toolCallId: "receipts-1",
    input: {
      input:
        "*** Begin Patch\n*** Delete File: src/app.ts\n*** Update File: src/move.ts\n*** Move to: src/moved.ts\n*** Update File: src/image.bin\n*** Move to: src/moved.bin\n*** End Patch",
    },
    content: [],
    details: {
      files: [
        {
          path: "src/app.ts",
          operation: "delete",
          status: "applied",
          diff: "",
          diffTruncated: false,
        },
        {
          path: "src/move.ts",
          moveTo: "src/moved.ts",
          operation: "move",
          status: "applied",
          diff: "",
          diffTruncated: false,
        },
        {
          path: "src/image.bin",
          moveTo: "src/moved.bin",
          operation: "move",
          status: "applied",
          diff: "",
          diffTruncated: false,
        },
      ],
    },
    isError: false,
  });
  const review = await trees.reviewActive(repo);
  const metadata = record(readJson(path.join(runDirectory(base, launch.id), "review-edits.json")));
  const files = records(metadata.edits).map((row) => String(row.file));
  assert.deepEqual(files.sort(), [
    "src/app.ts",
    "src/image.bin",
    "src/move.ts",
    "src/moved.bin",
    "src/moved.ts",
  ]);
  assert.ok(records(metadata.edits).every((row) => row.tree === review.snapshot.tree));
});

nodeIt(
  "background job completion verifies literal output against the launch command",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-bg-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { id: "background" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch });
    await trees.select(repo);
    const input = (command: string) => ({ action: "start", command });
    const editedFiles = () =>
      records(
        record(readJson(path.join(runDirectory(base, launch.id), "review-edits.json"))).edits,
      ).map((edit) => edit.file);
    const startBackgroundJob = async (callId: string, command: string, id: string) => {
      const started = input(command);
      await trees.beginMutation(
        {
          type: "tool_call",
          toolCallId: callId,
          toolName: "background_command",
          input: started,
        },
        repo,
      );
      await trees.markActiveTouched({
        type: "tool_result",
        toolName: "background_command",
        toolCallId: callId,
        input: started,
        content: [],
        details: { id, cwd: repo, status: "running" },
        isError: false,
      });
    };
    const finishJob = (id: string, status: string) =>
      trees.markActiveTouched({
        type: "tool_result",
        toolName: "background_command",
        toolCallId: `${id}-status`,
        input: { action: "status", id },
        content: [],
        details: { id, status, finishedAt: new Date().toISOString() },
        isError: false,
      });

    await startBackgroundJob("bg-1", "printf 'literal job\\n' > generated.txt", "job-1");
    fs.writeFileSync(path.join(repo, "generated.txt"), "literal job\n");
    const pending = await trees.reviewActive(repo);
    const pendingWrites = pending.checkout.writes;
    await finishJob("job-1", "succeeded");
    const review = await trees.reviewActive(repo);
    assert.equal(
      review.checkout.writes,
      pendingWrites,
      "successful completion must not recount unchanged job output",
    );
    const metadata = record(
      readJson(path.join(runDirectory(base, launch.id), "review-edits.json")),
    );
    const edits = records(metadata.edits);
    assert.equal(edits.length, 1);
    const [row] = edits;
    assert.ok(row);
    assert.equal(row.file, "generated.txt");
    assert.equal(row.tree, review.snapshot.tree);

    await startBackgroundJob("bg-2", "printf 'kept\\n' > kept.txt && false", "job-2");
    fs.writeFileSync(path.join(repo, "kept.txt"), "kept\n");
    await finishJob("job-2", "failed");
    const failed = await trees.reviewActive(repo);
    assert.match(skepticEvidence(failed).diff, /\+kept/u);
    assert.deepEqual(editedFiles(), ["generated.txt"]);

    await startBackgroundJob("bg-3", "printf 'listed\\n' > listed.txt", "job-3");
    fs.writeFileSync(path.join(repo, "listed.txt"), "listed\n");
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "background_command",
      toolCallId: "bg-list",
      input: { action: "status" },
      content: [],
      details: { jobs: [{ id: "job-3", status: "succeeded" }], total: 1, nextOffset: null },
      isError: false,
    });
    const listed = await trees.reviewActive(repo);
    assert.deepEqual(editedFiles(), ["generated.txt", "listed.txt"]);
    const listedRow = records(
      record(readJson(path.join(runDirectory(base, launch.id), "review-edits.json"))).edits,
    ).find((edit) => edit.file === "listed.txt");
    assert.equal(listedRow?.tree, listed.snapshot.tree);
    assert.equal(listed.checkout.jobs.size, 0);

    await startBackgroundJob("bg-4", "printf 'pinned\\n' > pinned.txt", "job-4");
    fs.writeFileSync(path.join(repo, "pinned.txt"), "pinned\n");
    fs.writeFileSync(path.join(repo, "rejected.txt"), "before sibling\n");
    const rejected = await trees.reviewActive(repo);
    const rejectedWrites = rejected.checkout.writes;
    trees.markRejected(rejected);
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    const peer = new ReviewWorktrees([], new AbortController().signal, { base, launch: sibling });
    await peer.select(repo);
    const siblingContent = "after sibling\n";
    fs.writeFileSync(path.join(repo, "rejected.txt"), siblingContent);
    await peer.markActiveTouched({
      type: "tool_result",
      toolName: "write",
      toolCallId: "peer-rejected",
      input: { path: "rejected.txt", content: siblingContent },
      content: [],
      details: undefined,
      isError: false,
    });
    await finishJob("job-4", "succeeded");
    const pinned = await trees.reviewActive(repo);
    assert.equal(
      pinned.checkout.writes,
      rejectedWrites,
      "sibling edit to another rejected file must not be counted as job output",
    );
    assert.equal(pinned.checkout.steered?.writes, pinned.checkout.writes);
    assert.equal(pinned.snapshot.tree, rejected.snapshot.tree);
    assert.deepEqual(editedFiles(), ["generated.txt", "listed.txt", "pinned.txt"]);

    const restoredContent = fs.readFileSync(path.join(repo, "src/app.ts"), "utf8");
    const launchTree = (await trees.reviewActive(repo)).checkout.snapshot.tree;
    await startBackgroundJob("bg-5", "printf 'truncated\\n' > src/app.ts", "job-5");
    fs.writeFileSync(path.join(repo, "src/app.ts"), "truncated\n");
    const truncated = await trees.reviewActive(repo);
    const truncatedWrites = truncated.checkout.writes;
    trees.markRejected(truncated);
    fs.writeFileSync(path.join(repo, "src/app.ts"), restoredContent);
    await finishJob("job-5", "succeeded");
    const restored = await trees.reviewActive(repo);
    assert.equal(restored.snapshot.tree, launchTree);
    assert.ok(
      restored.checkout.writes > truncatedWrites,
      "restoring launch contents must count as a new change",
    );

    await startBackgroundJob("bg-6", "printf 'truncated again\\n' > src/app.ts", "job-6");
    fs.writeFileSync(path.join(repo, "src/app.ts"), "truncated again\n");
    const rejectedAgain = await trees.reviewActive(repo);
    const rejectedAgainWrites = rejectedAgain.checkout.writes;
    trees.markRejected(rejectedAgain);
    fs.writeFileSync(path.join(repo, "src/app.ts"), restoredContent);
    const concurrentContent = "sibling while restoring\n";
    fs.writeFileSync(path.join(repo, "concurrent.txt"), concurrentContent);
    await peer.markActiveTouched({
      type: "tool_result",
      toolName: "write",
      toolCallId: "peer-concurrent",
      input: { path: "concurrent.txt", content: concurrentContent },
      content: [],
      details: undefined,
      isError: false,
    });
    const expectedTree = (await captureSnapshot(repo, [], new AbortController().signal)).tree;
    await finishJob("job-6", "succeeded");
    const unpinned = await trees.reviewActive(repo);
    assert.equal(unpinned.snapshot.tree, expectedTree);
    assert.ok(
      unpinned.checkout.writes > rejectedAgainWrites,
      "restoring a rejected file must unpin it even while a sibling edits another file",
    );

    const earlyWrites = (await trees.reviewActive(repo)).checkout.writes;
    const earlyCommand = "printf 'early\\n' > early.txt";
    const earlyStarted = input(earlyCommand);
    await trees.beginMutation(
      {
        type: "tool_call",
        toolCallId: "bg-early",
        toolName: "background_command",
        input: earlyStarted,
      },
      repo,
    );
    fs.writeFileSync(path.join(repo, "early.txt"), "early\n");
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "background_command",
      toolCallId: "bg-early",
      input: earlyStarted,
      content: [],
      details: { id: "job-early", cwd: repo, status: "running" },
      isError: false,
    });
    fs.writeFileSync(path.join(repo, "sibling.txt"), "sibling\n");
    await finishJob("job-early", "succeeded");
    const early = await trees.reviewActive(repo);
    assert.equal(
      early.checkout.writes,
      earlyWrites + 1,
      "output written before the start receipt must be counted only once",
    );
  },
);

nodeIt(
  "confirming a background literal redirect prevents a sibling overlap from excluding it",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-confirm-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    const signal = new AbortController().signal;
    const before = await captureSnapshot(repo, [base], signal);
    const start: MutationStart = {
      cwd: repo,
      snapshot: before,
      started: 1_000,
      command: "printf 'literal job\\n' > generated.txt",
    };
    fs.writeFileSync(path.join(repo, "generated.txt"), "literal job\n");
    const after = await captureSnapshot(repo, [base], signal, before);
    const delta = await diffSnapshots(repo, before, after, { excerptLimit: 0, signal });
    assert.deepEqual(delta.files, ["generated.txt"]);
    const writes = new CheckoutWrites();
    const publisher = new EditPublisher();
    await writes.attribute(delta, after, {
      start: unverifiedMutation(start),
      observed: 2_000,
      signal,
      publisher,
      peers: undefined,
    });
    assert.equal(
      writes.shellWindows.get("generated.txt")?.confirmed,
      false,
      "an intermediate unverified refresh starts with an unconfirmed shell window",
    );
    const peer = new EditPublisher();
    await peer.record(after, ["generated.txt"], {
      observed: 2_500,
      start: { cwd: repo, snapshot: before, started: 1_500 },
      signal,
    });
    peer.publish(base, sibling.id);
    await writes.confirmLiteralOutputs(start, after, {
      observed: 3_000,
      signal,
      publisher,
    });
    assert.equal(writes.shellWindows.get("generated.txt")?.confirmed, true);
    assert.deepEqual(
      await siblingEdits(
        base,
        [sibling.id],
        { checkout: writes, snapshot: after, top: repo },
        signal,
      ),
      new Set(),
    );
  },
);

for (const [command, output] of [
  ["grep TODO large.log > report.txt", "report.txt"],
  ["grep -E 'TODO.*' large.log > report.txt", "report.txt"],
  ["grep TODO src/*.ts > report.txt", "report.txt"],
  ["grep TODO src/*.ts > 'report-?.txt'", "report-?.txt"],
  ["grep TODO src/*.ts > report-\\?.txt", "report-?.txt"],
] as const) {
  nodeIt(
    `an intermediate background refresh keeps sibling changes out of ${command}`,
    async (t) => {
      const { repo, context, runner, settle, changedFiles } = await sharedCheckout(t);
      const prompts = captureReviewPrompts(context);
      fs.writeFileSync(path.join(repo, "large.log"), "TODO\n");
      const call = {
        toolName: "background_command",
        toolCallId: "bg-refresh",
        input: { action: "start", command },
      };
      await runner.emitToolCall({ type: "tool_call", ...call });
      await runner.emitToolResult({
        ...toolReceipt(call.toolName, call.input),
        toolCallId: call.toolCallId,
        details: { id: "job-refresh", cwd: repo, status: "running" },
      });
      fs.writeFileSync(path.join(repo, output), "TODO\n");
      fs.writeFileSync(path.join(repo, "peer.ts"), "peer generated\n");
      assert.deepEqual(await changedFiles(repo), [output]);
      await settle();
      assert.match(prompts[0] ?? "", /\+TODO/u);
      assert.doesNotMatch(prompts[0] ?? "", /peer\.ts|peer generated/u);
    },
  );
}

for (const [command, file, content, marker] of [
  ["printf 'tilde\\n' > ~/repo/tilde.txt", "tilde.txt", "tilde\n", /\+tilde/u],
  ["printf 'ansi\\n' > $'report-\\x3f.txt'", "report-?.txt", "ansi\n", /\+ansi/u],
  ["printf 'glob\\n' > out-[12].txt", "out-1.txt", "glob\n", /\+glob/u],
] as const) {
  nodeIt(`a nonliteral redirect falls back to snapshot attribution for ${command}`, async (t) => {
    const { repo, context, runner, settle, changedFiles } = await sharedCheckout(t);
    const prompts = captureReviewPrompts(context);
    const call = {
      toolName: "background_command",
      toolCallId: "bg-nonliteral",
      input: { action: "start", command },
    };
    await runner.emitToolCall({ type: "tool_call", ...call });
    await runner.emitToolResult({
      ...toolReceipt(call.toolName, call.input),
      toolCallId: call.toolCallId,
      details: { id: "job-nonliteral", cwd: repo, status: "running" },
    });
    fs.writeFileSync(path.join(repo, file), content);
    assert.deepEqual(await changedFiles(repo), [file]);
    await settle();
    assert.match(prompts[0] ?? "", marker);
  });
}

nodeIt(
  "a background literal rewrite of an attributed file publishes its verified snapshot after an intermediate refresh",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-bg-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { id: "rewrite" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch });
    await trees.select(repo);
    const row = (file: string) =>
      records(
        record(readJson(path.join(runDirectory(base, launch.id), "review-edits.json"))).edits,
      ).find((edit) => edit.file === file);
    const startBackgroundJob = async (callId: string, command: string, id: string) => {
      const input = { action: "start", command };
      await trees.beginMutation(
        {
          type: "tool_call",
          toolCallId: callId,
          toolName: "background_command",
          input,
        },
        repo,
      );
      await trees.markActiveTouched({
        type: "tool_result",
        toolName: "background_command",
        toolCallId: callId,
        input,
        content: [],
        details: { id, cwd: repo, status: "running" },
        isError: false,
      });
    };
    const finishJob = (id: string) =>
      trees.markActiveTouched({
        type: "tool_result",
        toolName: "background_command",
        toolCallId: `${id}-status`,
        input: { action: "status", id },
        content: [],
        details: { id, status: "succeeded", finishedAt: new Date().toISOString() },
        isError: false,
      });

    const confirmedInput = { command: "printf 'first\\n' > confirmed.txt" };
    await trees.beginMutation(
      {
        type: "tool_call",
        toolCallId: "confirmed-shell",
        toolName: "bash",
        input: confirmedInput,
      },
      repo,
    );
    fs.writeFileSync(path.join(repo, "confirmed.txt"), "first\n");
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "bash",
      toolCallId: "confirmed-shell",
      input: confirmedInput,
      content: [],
      details: undefined,
      isError: false,
    });
    fs.writeFileSync(path.join(repo, "owned.txt"), "owned\n");
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "write",
      toolCallId: "owned-editor",
      input: { path: "owned.txt", content: "owned\n" },
      content: [],
      details: undefined,
      isError: false,
    });

    for (const [id, file, command, content] of [
      [
        "confirmed",
        "confirmed.txt",
        "printf 'rewritten confirmed\\n' > confirmed.txt",
        "rewritten confirmed\n",
      ],
      ["owned", "owned.txt", "printf 'rewritten owned\\n' > owned.txt", "rewritten owned\n"],
    ] as const) {
      await startBackgroundJob(`bg-${id}`, command, `job-${id}`);
      fs.writeFileSync(path.join(repo, file), content);
      await trees.reviewActive(repo);
      await finishJob(`job-${id}`);
      const tree = (await captureSnapshot(repo, [], new AbortController().signal)).tree;
      assert.ok(tree !== undefined);
      assert.equal(row(file)?.tree, tree);
    }

    await startBackgroundJob(
      "bg-composed",
      "printf 'new\\n' > composed.txt && printf 'body\\n' >> composed.txt",
      "job-composed",
    );
    fs.writeFileSync(path.join(repo, "composed.txt"), "new\nbody\n");
    const pendingComposed = await trees.reviewActive(repo);
    assert.equal(
      row("composed.txt"),
      undefined,
      "intermediate refresh observes the job without verified publication",
    );
    assert.equal(
      pendingComposed.checkout.jobs.get("job-composed")?.snapshot.tree,
      pendingComposed.snapshot.tree,
      "job snapshot matches the checkout snapshot before completion",
    );
    await finishJob("job-composed");
    const composedTree = (await captureSnapshot(repo, [], new AbortController().signal)).tree;
    assert.ok(composedTree !== undefined);
    assert.equal(row("composed.txt")?.tree, composedTree);

    const ownedTree = row("owned.txt")?.tree;
    assert.ok(ownedTree !== undefined);
    await startBackgroundJob("bg-sibling", "printf 'job literal\\n' > owned.txt", "job-sibling");
    fs.writeFileSync(path.join(repo, "owned.txt"), "sibling edit\n");
    await trees.reviewActive(repo);
    await finishJob("job-sibling");
    const siblingTree = (await captureSnapshot(repo, [], new AbortController().signal)).tree;
    assert.notEqual(siblingTree, ownedTree);
    assert.equal(
      row("owned.txt")?.tree,
      ownedTree,
      "a sibling rewrite that does not match the literal output is not published",
    );

    await startBackgroundJob(
      "bg-double",
      "printf 'first\\n' > owned.txt && printf 'second\\n' > owned.txt",
      "job-double",
    );
    fs.writeFileSync(path.join(repo, "owned.txt"), "first\n");
    await trees.reviewActive(repo);
    await finishJob("job-double");
    const restoredTree = (await captureSnapshot(repo, [], new AbortController().signal)).tree;
    assert.notEqual(restoredTree, ownedTree);
    assert.equal(
      row("owned.txt")?.tree,
      ownedTree,
      "an earlier redirect cannot confirm a sibling restoration",
    );
  },
);

nodeIt(
  "literal shell redirects confirm composed outputs, >& targets, and literal tildes",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-redirects-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { id: "redirects" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch });
    await trees.select(repo);
    const row = (file: string) =>
      records(
        record(readJson(path.join(runDirectory(base, launch.id), "review-edits.json"))).edits,
      ).find((edit) => edit.file === file);
    const shell = async (
      toolCallId: string,
      command: string,
      {
        env = process.env,
        background = false,
      }: { readonly env?: NodeJS.ProcessEnv; readonly background?: boolean } = {},
    ) => {
      const toolName = background ? "background_command" : "bash";
      const input = background ? { action: "start", command } : { command };
      await trees.beginMutation(
        {
          type: "tool_call",
          toolCallId,
          toolName,
          input,
        },
        repo,
      );
      execFileSync("bash", ["-c", command], { cwd: repo, env });
      await trees.markActiveTouched({
        type: "tool_result",
        toolCallId,
        toolName,
        input,
        content: [],
        details: background
          ? { id: `job-${toolCallId}`, cwd: repo, status: "succeeded", exitCode: 0 }
          : undefined,
        isError: false,
      });
      return (await captureSnapshot(repo, [], new AbortController().signal)).tree;
    };

    for (const [id, command, files, options] of [
      [
        "composed",
        "printf 'new\\n' > composed.txt && printf 'body\\n' >> composed.txt",
        ["composed.txt"],
      ],
      [
        "repeated",
        "printf 'first\\n' > repeated.txt && printf 'second\\n' > repeated.txt",
        ["repeated.txt"],
        { background: true },
      ],
      [
        "duplicate-output",
        "printf 'first\\n' > first.txt && printf 'second\\n' >& second.txt",
        ["first.txt", "second.txt"],
      ],
      [
        "overwrite-output",
        "printf 'first\\n' > overwrite.txt && printf 'second\\n' >& overwrite.txt",
        ["overwrite.txt"],
      ],
      ["literal-tilde", "printf 'ok\\n' > notes~", ["notes~"]],
      ["literal-tilde-middle", "printf 'ok\\n' > foo~bar", ["foo~bar"]],
    ] as const) {
      const tree = await shell(id, command, options);
      assert.ok(tree !== undefined);
      for (const file of files) {
        assert.equal(row(file)?.tree, tree, `${command} confirms ${file}`);
      }
    }
    assert.equal(fs.readFileSync(path.join(repo, "composed.txt"), "utf8"), "new\nbody\n");
    assert.equal(fs.readFileSync(path.join(repo, "repeated.txt"), "utf8"), "second\n");
    assert.equal(fs.readFileSync(path.join(repo, "second.txt"), "utf8"), "second\n");
    assert.equal(fs.readFileSync(path.join(repo, "overwrite.txt"), "utf8"), "second\n");

    const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-home-"));
    t.after(() => fs.rmSync(fixtureHome, { recursive: true, force: true }));
    for (const [id, argument, file, expected] of [
      [
        "assignment-tilde",
        "PATH=~/bin:/usr/bin",
        "config.txt",
        `PATH=${fixtureHome}/bin:/usr/bin\n`,
      ],
      ["append-tilde", "PATH+=:~/bin", "append.txt", `PATH+=:${fixtureHome}/bin\n`],
      ["subscript-tilde", "arr[0]=~/bin", "subscript.txt", `arr[0]=${fixtureHome}/bin\n`],
      [
        "quoted-subscript-tilde",
        'arr["key"]=~/bin',
        "quoted-subscript.txt",
        `arr[key]=${fixtureHome}/bin\n`,
      ],
      [
        "nested-subscript-tilde",
        "arr[map[0]]=~/bin",
        "nested-subscript.txt",
        `arr[map[0]]=${fixtureHome}/bin\n`,
      ],
    ] as const) {
      const assignmentTree = await shell(id, `printf '%s\\n' ${argument} > ${file}`, {
        env: { ...process.env, HOME: fixtureHome },
      });
      assert.ok(assignmentTree !== undefined);
      assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), expected);
      assert.equal(
        row(file),
        undefined,
        `${argument} tilde expansion makes the assignment argument nonliteral`,
      );
    }
    const procSubst = await shell(
      "input-proc-subst",
      "cat < <(printf hello | tee copy.txt) > proc-out.txt",
    );
    assert.ok(procSubst !== undefined);
    assert.equal(fs.readFileSync(path.join(repo, "copy.txt"), "utf8"), "hello");
    assert.equal(fs.readFileSync(path.join(repo, "proc-out.txt"), "utf8"), "hello");

    const review = await trees.reviewActive(repo);
    for (const file of [
      "config.txt",
      "append.txt",
      "subscript.txt",
      "quoted-subscript.txt",
      "nested-subscript.txt",
      "copy.txt",
      "proc-out.txt",
    ]) {
      assert.ok(
        review.checkout.shellFiles.has(file),
        "expanded assignment and process-substitution outputs stay attributed as shell edits",
      );
    }
  },
);

nodeIt(
  "a sibling editing the same file twice during an opaque job keeps a rejection pinned",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-bg-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { id: "opaque" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch });
    await trees.select(repo);
    const peer = new ReviewWorktrees([], new AbortController().signal, { base, launch: sibling });
    await peer.select(repo);
    const started = { action: "start", command: opaqueWrite };
    await trees.beginMutation(
      {
        type: "tool_call",
        toolCallId: "bg-opaque",
        toolName: "background_command",
        input: started,
      },
      repo,
    );
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "background_command",
      toolCallId: "bg-opaque",
      input: started,
      content: [],
      details: { id: "job-opaque", cwd: repo, status: "running" },
      isError: false,
    });
    const siblingWrite = async (callId: string, content: string) => {
      const input = { path: "src/app.ts", content };
      await peer.beginMutation(
        { type: "tool_call", toolCallId: callId, toolName: "write", input },
        repo,
      );
      fs.writeFileSync(path.join(repo, "src/app.ts"), content);
      await peer.markActiveTouched({
        type: "tool_result",
        toolName: "write",
        toolCallId: callId,
        input,
        content: [],
        details: undefined,
        isError: false,
      });
    };
    await siblingWrite("peer-1", "sibling one\n");
    const pinned = await trees.reviewActive(repo);
    const pinnedWrites = pinned.checkout.writes;
    trees.markRejected(pinned);
    await siblingWrite("peer-2", "sibling two\n");
    await trees.markActiveTouched({
      type: "tool_result",
      toolName: "background_command",
      toolCallId: "bg-opaque-done",
      input: { action: "status", id: "job-opaque" },
      content: [],
      details: { id: "job-opaque", status: "succeeded" },
      isError: false,
    });
    const after = await trees.reviewActive(repo);
    assert.equal(after.checkout.writes, pinnedWrites);
    assert.equal(after.checkout.steered?.writes, after.checkout.writes);
    assert.equal(after.snapshot.tree, pinned.snapshot.tree);
  },
);

function backgroundCompletionMessage(id: string, status: string, command: string, idsOnly = false) {
  const header = {
    id,
    status,
    exitCode: status === "succeeded" ? 0 : 1,
    commandPreview: command.slice(0, 160),
    logFile: `/tmp/background-commands/${id}/output.log`,
  };
  return {
    role: "custom" as const,
    customType: "background-command-complete",
    content: `Background commands finished:\n${JSON.stringify(header)}`,
    display: true,
    details: idsOnly ? { jobIds: [id] } : { jobIds: [id], jobs: [{ id, status }] },
    timestamp: Date.now(),
  };
}

nodeIt(
  "failed background job completion does not claim a peer's matching literal output",
  async (t) => {
    const { repo, base, context, runner, settle, changedFiles } = await sharedCheckout(t);
    const prompts = captureReviewPrompts(context);
    const id = "11111111-1111-4111-8111-111111111111";
    const command = "false && printf 'literal job\\n' > generated.txt";
    const call = {
      toolName: "background_command",
      toolCallId: "bg-failed",
      input: { action: "start", command },
    };
    await runner.emitToolCall({ type: "tool_call", ...call });
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    const peer = new ReviewWorktrees([], new AbortController().signal, { base, launch: sibling });
    await peer.select(repo);
    const content = "literal job\n";
    fs.writeFileSync(path.join(repo, "generated.txt"), content);
    await peer.markActiveTouched({
      type: "tool_result",
      toolName: "write",
      toolCallId: "peer-write",
      input: { path: "generated.txt", content },
      content: [],
      details: undefined,
      isError: false,
    });
    await runner.emitToolResult({
      ...toolReceipt(call.toolName, call.input),
      toolCallId: call.toolCallId,
      details: { id, cwd: repo, status: "running" },
    });
    await runner.emitMessageEnd({
      type: "message_end",
      message: backgroundCompletionMessage(id, "failed", command),
    });
    await settle();
    assert.equal(prompts.length, 0);
    assert.equal(await changedFiles(repo), undefined);
  },
);

nodeIt(
  "background completion notices preserve parent attribution for failed and successful jobs",
  async (t) => {
    const { repo, base, context, parentRunner, run, settle, changedFiles } =
      await parentCheckout(t);
    const prompts = captureReviewPrompts(context);
    const begin = async (id: string, command: string) => {
      const input = { action: "start", command };
      const call = { toolName: "background_command", toolCallId: id, input };
      await parentRunner.emitToolCall({ type: "tool_call", ...call });
      await parentRunner.emitToolResult({
        type: "tool_result",
        ...call,
        content: [],
        details: { id, cwd: repo, status: "running" },
        isError: false,
      });
    };
    const finish = (id: string, status: string, command: string, idsOnly = false) =>
      parentRunner.emitMessageEnd({
        type: "message_end",
        message: backgroundCompletionMessage(id, status, command, idsOnly),
      });

    const failedId = "22222222-2222-4222-8222-222222222222";
    const failedCommand = "false && printf 'child edit\\n' > src/app.ts";
    await begin(failedId, failedCommand);
    await run({ command: opaqueWrite });
    await finish(failedId, "failed", failedCommand);
    await settle();
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.deepEqual(await changedFiles(repo), ["src/app.ts"]);

    const successId = "33333333-3333-4333-8333-333333333333";
    const successCommand = "printf 'parent job\\n' > parent.txt";
    await begin(successId, successCommand);
    fs.writeFileSync(path.join(repo, "parent.txt"), "parent job\n");
    await finish(successId, "succeeded", successCommand, true);
    const metadata = record(readJson(path.join(base, "review-edits.json")));
    assert.deepEqual(
      records(metadata.edits).map((edit) => edit.file),
      ["parent.txt"],
    );
  },
);

nodeIt(
  "rebuilds corrupt edit metadata and retries the original edit tree after an external rewrite",
  async (t) => {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-edits-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo);
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    const { signal } = new AbortController();
    const observer = new ReviewWorktrees([], signal, { base, launch: sibling });
    await observer.select(repo);
    const evidence = async () => skepticEvidence(await observer.reviewActive(repo));
    const metadata = path.join(runDirectory(base, launch.id), "review-edits.json");
    const trees = new ReviewWorktrees([], signal, { base, launch });
    await trees.select(repo);
    const file = "src/app.ts";
    const edit = async (content: string) => {
      fs.writeFileSync(path.join(repo, file), content);
      await trees.markActiveTouched({
        type: "tool_result",
        toolName: "write",
        toolCallId: "edit",
        input: { path: file, content },
        content: [],
        details: undefined,
        isError: false,
      });
    };
    const checkPublication = (tree: string | undefined) => {
      assert.ok(tree !== undefined);
      const published = record(readJson(metadata));
      assert.equal(published.version, 1);
      const edits = records(published.edits);
      assert.equal(edits.length, 1);
      const [row] = edits;
      assert.ok(row);
      assert.equal(row.top, fs.realpathSync(repo));
      assert.equal(row.file, file);
      assert.equal(row.tree, tree);
      assert.equal(typeof row.observed, "number");
    };
    fs.writeFileSync(metadata, "{");
    await edit("first edit\n");
    const first = await trees.reviewActive(repo);
    checkPublication(first.snapshot.tree);
    assert.equal(first.checkout.editPending, false);
    assert.deepEqual((await evidence()).changedFiles, []);

    fs.unlinkSync(metadata);
    fs.mkdirSync(metadata);
    await edit("second edit\n");
    await trees.reviewActive(repo);
    await edit("latest confirmed edit\n");
    const review = await trees.reviewActive(repo);
    assert.match(review.full.diff, /\+latest confirmed edit/u);
    fs.rmdirSync(metadata);
    fs.writeFileSync(path.join(repo, file), "external rewrite\n");
    await observer.markActiveTouched(toolReceipt("bash", { command: "format src/app.ts" }));
    const retry = await trees.reviewActive(repo);
    assert.notEqual(retry.snapshot.tree, review.snapshot.tree);
    checkPublication(review.snapshot.tree);
    assert.equal(retry.checkout.editPending, false);
    const external = await evidence();
    assert.deepEqual(external.changedFiles, [file]);
    assert.match(external.diff, /\+external rewrite/u);
  },
);

nodeIt(
  "shared benchmarks exclude confirmed sibling versions but review shell rewrites",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, toolResult, turnEnd, beforeSettle } = await startSentinel(
      t,
      repo,
    );
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    for (const child of [launch, sibling]) {
      write(path.join(runDirectory(base, child.id), "launch.json"), child);
    }
    const prompts = captureReviewPrompts(context);
    const trees = new ReviewWorktrees([], new AbortController().signal, { base, launch: sibling });
    await trees.select(repo);
    const event = {
      type: "tool_result" as const,
      toolCallId: "edit",
      content: [],
      details: undefined,
      isError: false,
    };
    fs.writeFileSync(path.join(repo, "sibling.ts"), "sibling version\n");
    await trees.markActiveTouched({
      ...event,
      toolName: "write",
      input: { path: "sibling.ts", content: "sibling version\n" },
    });
    await trees.reviewTurn(repo);
    const corrupt = makeLaunch(base, repo, { id: "corrupt" });
    const dir = runDirectory(base, corrupt.id);
    write(path.join(dir, "launch.json"), corrupt);
    fs.writeFileSync(path.join(dir, "review-edits.json"), "{");
    const shell = async (command: string) => {
      execFileSync("bash", ["-c", command], { cwd: repo });
      await toolResult({ ...event, toolName: "bash", input: { command } }, context);
      await turnEnd(makeTurnEvent("bash"), context);
      await beforeSettle(settleEvent, context);
    };
    await shell('node -e \'console.time("benchmark"); console.timeEnd("benchmark")\'');
    assert.equal(prompts.length, 0);
    await shell("printf 'shell rewrite\\n' > sibling.ts");
    assert.match(prompts[0] ?? "", /\+shell rewrite/u);
  },
);

for (const finished of [false, true]) {
  nodeIt(
    `reviews a background write ${finished ? "already finished at start" : "in a nested job directory"}`,
    async (t) => {
      const { repo, context, runner, settle, changedFiles } = await sharedCheckout(t);
      const prompts = captureReviewPrompts(context);
      const cwd = finished ? repo : path.join(repo, "src");
      const command = "printf 'generated value\\n' > output.txt";
      const call = {
        toolName: "background_command",
        toolCallId: "generate",
        input: { action: "start", command, ...(finished ? {} : { cwd: "src" }) },
      };
      const generate = () => execFileSync("bash", ["-c", command], { cwd });
      await runner.emitToolCall({ type: "tool_call", ...call });
      if (finished) {
        generate();
      }
      await runner.emitToolResult({
        ...toolReceipt(call.toolName, call.input),
        toolCallId: call.toolCallId,
        details: {
          id: "job",
          cwd,
          status: finished ? "succeeded" : "running",
          ...(finished ? { finishedAt: new Date().toISOString() } : {}),
        },
      });
      if (!finished) {
        generate();
      }
      await settle();
      assert.match(prompts[0] ?? "", /\+generated value/u);
      assert.deepEqual(await changedFiles(repo), [finished ? "output.txt" : "src/output.txt"]);
    },
  );
}

nodeIt(
  "a lost shell-turn baseline keeps generated files visible under the shared-worktree warning",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, context, toolResult, turnEnd, beforeSettle } = await startSentinel(t, repo);
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    const prompts = captureReviewPrompts(context);
    fs.writeFileSync(path.join(repo, "own.ts"), "explicit edit\n");
    await toolResult(
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "own",
        input: { path: "own.ts" },
        content: [],
        details: undefined,
        isError: false,
      },
      context,
    );
    await turnEnd(makeTurnEvent("write"), context);
    // Prune the temporary snapshot while keeping the committed entry tree available.
    execFileSync("git", ["prune", "--expire=now"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "output.txt"), "generated file\n");
    await toolResult(
      {
        type: "tool_result",
        toolName: "background_command",
        toolCallId: "build",
        parentToolCallId: "script",
        input: { action: "start", command: "codegen" },
        content: [],
        details: undefined,
        isError: false,
      },
      context,
    );
    await turnEnd(makeTurnEvent("codemode"), context);
    await beforeSettle(settleEvent, context);
    assert.match(prompts[0] ?? "", /Shared worktree: another sibling[\s\S]*\+generated file/u);
  },
);

nodeIt(
  "same-root continuations and earlier isolated runs do not hide generated worktree files",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, toolResult, beforeSettle } = await startSentinel(t, repo);
    const prompts = captureReviewPrompts(context);
    const earlier = makeLaunch(base, repo, { id: "earlier", createdAt: launch.createdAt - 100 });
    write(path.join(runDirectory(base, earlier.id), "launch.json"), earlier);
    write(path.join(runDirectory(base, earlier.id), "result.json"), {
      id: earlier.id,
      owner: earlier.owner,
      status: "completed",
      endedAt: launch.createdAt - 1,
    });
    const sameRoot = makeLaunch(base, repo, { id: "continued", rootId: launch.rootId });
    write(path.join(runDirectory(base, sameRoot.id), "launch.json"), sameRoot);
    fs.writeFileSync(path.join(repo, "own.ts"), "child edit\n");
    fs.writeFileSync(path.join(repo, "generated.ts"), "bash artifact\n");
    await toolResult(
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "write",
        input: { path: "own.ts" },
        content: [],
        details: undefined,
        isError: false,
      },
      context,
    );
    await beforeSettle(settleEvent, context);
    assert.doesNotMatch(prompts[0] ?? "", /Shared worktree/u);
    assert.match(prompts[0] ?? "", /generated\.ts, own\.ts[\s\S]*\+bash artifact/u);
  },
);

nodeIt("PR-base settlement skips inherited work for an isolated writer", async (t) => {
  const repo = initGitRepo(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("branch", "stack-base");
  git("switch", "-qc", "feature");
  git("config", "branch.feature.gh-merge-base", "stack-base");
  fs.writeFileSync(path.join(repo, "src/app.ts"), "pre-existing branch commit\n");
  git("commit", "-qam", "Earlier commit");
  fs.writeFileSync(path.join(repo, "dirty.ts"), "pre-existing dirty file\n");
  const fixture = await startSentinel(t, repo);
  const { context, beforeSettle, toolResult } = fixture;
  const prompts = captureReviewPrompts(context);
  await beforeSettle(settleEvent, context);
  assert.equal(prompts.length, 0);
  const trees = new ReviewWorktrees([], t.signal);
  await trees.select(repo);
  git("branch", "moved-base", "stack-base");
  git("config", "branch.feature.gh-merge-base", "moved-base");
  const inherited = await trees.reviewActive(repo);
  assert.equal(shouldRunSkeptic(inherited, true), false);
  assert.equal(shouldSkipFinalPause(inherited, false, true), true);
  await beforeSettle(settleEvent, context);
  assert.equal(prompts.length, 0, "resetting the base does not make inherited work a child edit");
  const destination = initGitRepo(t);
  await sendTool(fixture, destination, "change_dir", { path: destination });
  await beforeSettle(settleEvent, { ...context, cwd: destination });
  assert.equal(prompts.length, 0, "leaving a base-reset checkout does not review inherited work");
  await sendTool(fixture, repo, "change_dir", { path: repo });
  await toolResult(
    toolReceipt("background_command", { action: "start", command: "npm run check" }),
    context,
  );
  await beforeSettle(settleEvent, context);
  assert.equal(prompts.length, 0);
  fs.writeFileSync(path.join(repo, "own.ts"), "own edit\n");
  await toolResult(toolReceipt("write", { path: "own.ts", content: "own edit\n" }), context);
  await beforeSettle(settleEvent, context);
  assert.equal(prompts.length, 1);
  const prompt = prompts[0] ?? "";
  assert.match(prompt, /\+pre-existing branch commit/u);
  assert.match(prompt, /\+own edit/u);
  assert.doesNotMatch(prompt, /Shared worktree/u);
});

nodeIt(
  "a read-only sibling's shell output stays outside the writer's receipt and prompt",
  async (t) => {
    const repo = initGitRepo(t);
    const fixture = await startSentinel(t, repo);
    const { base, context, beforeSettle, changedFiles } = fixture;
    const prompts = captureReviewPrompts(context);
    const observer = makeLaunch(base, repo, { id: "observer", readOnly: true });
    write(path.join(runDirectory(base, observer.id), "launch.json"), observer);
    fs.writeFileSync(path.join(repo, "sample.out"), "observer output\n");
    fs.writeFileSync(path.join(repo, "own.ts"), "own edit\n");
    await sendTool(fixture, repo, "write", { path: "own.ts", content: "own edit\n" });
    assert.deepEqual(await changedFiles(repo), ["own.ts"]);
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /Shared worktree: diff is scoped to the 1 file/u);
    assert.match(prompts[0] ?? "", /\+own edit/u);
    assert.doesNotMatch(prompts[0] ?? "", /sample\.out|observer output/u);
  },
);

nodeIt(
  "a multi-directory turn reviews the departed change without inherited PR-base work",
  async (t) => {
    const source = initGitRepo(t);
    const target = initGitRepo(t);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: target });
    git("branch", "stack-base");
    git("switch", "-qc", "feature");
    git("config", "branch.feature.gh-merge-base", "stack-base");
    fs.writeFileSync(path.join(target, "inherited.ts"), "inherited work\n");
    git("add", ".");
    git("commit", "-qm", "Inherited commit");
    const fixture = await startSentinel(t, source);
    const { context, turnEnd, beforeSettle } = fixture;
    const prompts = captureReviewPrompts(context);
    fs.writeFileSync(path.join(source, "own.ts"), "child edit\n");
    await sendTool(fixture, source, "write", { path: "own.ts", content: "child edit\n" });
    await sendTool(fixture, target, "change_dir", { path: target });
    await turnEnd(makeTurnEvent("write"), { ...context, cwd: target });
    await beforeSettle(settleEvent, { ...context, cwd: target });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /\+child edit/u);
    assert.doesNotMatch(prompts[0] ?? "", /inherited\.ts|inherited work/u);
  },
);

nodeIt(
  "PR-base reviews exclude earlier sibling commits as well as sibling edits in incremental focus",
  async (t) => {
    const repo = initGitRepo(t);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("branch", "stack-base");
    git("switch", "-qc", "feature");
    git("config", "branch.feature.gh-merge-base", "stack-base");
    fs.writeFileSync(path.join(repo, "src/app.ts"), "previous sibling\n");
    git("commit", "-qam", "Sibling commit");
    const { base, launch, context, toolResult, beforeSettle } = await startSentinel(t, repo);
    const sibling = makeLaunch(base, path.join(repo, "src"), {
      id: "prior",
      createdAt: launch.createdAt - 100,
    });
    const dir = runDirectory(base, sibling.id);
    write(path.join(dir, "launch.json"), sibling);
    write(path.join(dir, "result.json"), {
      id: sibling.id,
      owner: sibling.owner,
      status: "completed",
      endedAt: launch.createdAt - 1,
    });
    fs.writeFileSync(path.join(repo, "src/app.ts"), "later sibling\n");
    fs.writeFileSync(path.join(repo, "own.ts"), "owned line\n");
    await toolResult(
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "write",
        input: { path: "own.ts" },
        content: [],
        details: undefined,
        isError: false,
      },
      context,
    );
    const prompts = captureReviewPrompts(context);
    await beforeSettle(settleEvent, context);
    assert.match(
      prompts[0] ?? "",
      /Shared worktree: diff is scoped to the 1 file[\s\S]*\+owned line/u,
    );
    assert.doesNotMatch(prompts[0] ?? "", /previous sibling|later sibling|src\/app\.ts/u);
  },
);

nodeIt("uses reviewed checkout rules when the host supplies scoped instructions", async (t) => {
  const repo = initGitRepo(t);
  const { context, beforeSettle } = await startSentinel(t, repo, {
    standingRules: "Other repo only",
  });
  const prompts = captureReviewPrompts(context);
  const global = { path: "/global/AGENTS.md", content: "Always check CI" };
  Object.assign(context, {
    getContextFilesForDirectory: (top: string) => {
      assert.equal(top, fs.realpathSync(repo));
      return [global, global, { path: path.join(top, "AGENTS.md"), content: "Use local tools" }];
    },
  });
  fs.writeFileSync(path.join(repo, "fixture.ts"), "actual change\n");
  await beforeSettle(settleEvent, context);
  const prompt = prompts[0] ?? "";
  assert.match(prompt, /Always check CI[\s\S]*Use local tools/u);
  assert.equal(prompt.split("Always check CI").length, 2);
  assert.doesNotMatch(prompt, /Other repo only/u);
});

nodeIt(
  "overflow grounds only visible changes but checks approvals against the intact file",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch } = await startSentinel(t, repo);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(repo);
    const file = "src/app.ts";
    const app = path.join(repo, file);
    fs.writeFileSync(app, "before();\n");
    await trees.acknowledge(await trees.reviewActive(repo));
    fs.writeFileSync(app, "after();\n");
    const memory = new ReviewerMemory();
    const approved = { ...finding(file, "after();"), kind: "bug" as const };
    memory.remember([approved], "approved", await trees.reviewActive(repo));
    fs.writeFileSync(path.join(repo, "other.ts"), `unseen();\n${"// bulk content\n".repeat(3000)}`);
    const { full, focus, top, snapshot } = await trees.reviewActive(repo);
    let prompt = "";
    const model = { ...makeModel("openai", "gpt-6-luna"), contextWindow: 8192 };
    const outcome = await evaluateLiveSkeptic(base, launch, {
      modelRegistry: makeStreamRegistry([model], async (_, text) => {
        prompt = text;
        return fakeAssistant(
          JSON.stringify({
            action: "flag",
            findings: [approved, finding("other.ts", "unseen();")],
          }),
        );
      }),
      judgeSpec: "auto",
      ownerContext: undefined,
      taskPrompt: launch.prompt,
      guidance: [],
      changedFiles: full.files,
      diff: full.diff,
      review: {
        description: top,
        history: [],
        priorFindings: memory.forWorktree(top),
        tree: snapshot.tree,
        final: true,
        focus: focus.diff,
        sharedScope: undefined,
      },
      failed: new Set(),
      signal: undefined,
    });
    assert.match(prompt, /Omitted .*other\.ts[\s\S]*\+after\(\);/u);
    assert.doesNotMatch(prompt, /unseen|Incremental review focus/u);
    assert.equal(outcome.kind, "verdict");
    assert.equal(outcome.verdict.droppedUngrounded, 1);
    assert.deepEqual(outcome.verdict.blocking, []);
  },
);

nodeIt(
  "defers leftover artifacts until settlement and rechecks changed approved files",
  async (t) => {
    const repo = initGitRepo(t);
    const { context, beforeSettle, turnEnd, toolResult, escFile, base, launch } =
      await startSentinel(t, repo);
    const file = "probe.ts";
    const artifact = { ...finding(file, "console.log('probe');"), kind: "leftover_artifact" };
    const prompts = captureReviewPrompts(context, () => [artifact]);
    fs.writeFileSync(path.join(repo, file), `${artifact.excerpt}\n${"// filler\n".repeat(400)}`);
    const run = async (final: boolean) => {
      if (!final) {
        await toolResult(toolReceipt("write", { path: file }), context);
      }
      const check = final
        ? beforeSettle(settleEvent, context)
        : turnEnd(makeTurnEvent("write"), context);
      let settled = false;
      const finished = Promise.resolve(check).finally(() => {
        settled = true;
      });
      await waitFor(() => settled || fs.existsSync(escFile), "review completed or paused");
      const pause = read(escFile, escalationSchema);
      if (pause) {
        resolveActiveEscalation(base, launch, "approved");
      }
      await finished;
      return pause?.findings?.[0]?.kind;
    };
    assert.equal(await run(false), undefined);
    assert.equal(await run(true), "leftover_artifact");
    assert.match(prompts[1] ?? "", /observed \[leftover_artifact\]/u);
    fs.writeFileSync(path.join(repo, "unrelated.ts"), "// unrelated\n".repeat(150));
    assert.equal(await run(true), undefined);
    fs.appendFileSync(path.join(repo, file), "console.log('changed');\n");
    assert.equal(await run(true), "leftover_artifact");
    assert.equal(prompts.length, 4);
  },
);

nodeIt(
  "mid-run observations wake nobody; unresolved notes reach completion once, excluding approved hunks",
  { timeout: 10_000 },
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, turnEnd, toolResult, beforeSettle, escFile } =
      await startSentinel(t, repo);
    const dir = runDirectory(base, launch.id);
    write(path.join(dir, "launch.json"), launch);
    const file = "src/app.ts";
    const unresolved = finding(file, "export const timeout = 60_000;", false);
    const approved = finding(file, "export const retries = 0;");
    let calls = 0;
    const prompts = captureReviewPrompts(context, () => {
      calls += 1;
      if (calls === 1) {
        return [unresolved, { ...approved, blocking: false }];
      }
      const repeated = { ...unresolved, kind: "intent_drift", excerpt: "const timeout = 60_000" };
      return calls === 2
        ? [repeated, approved]
        : [repeated, { ...approved, blocking: false, kind: "dropped_behavior" }];
    });
    const app = path.join(repo, file);
    fs.writeFileSync(app, `${unresolved.excerpt}\n${approved.excerpt}\n${"// line\n".repeat(400)}`);
    await toolResult(toolReceipt("write", { path: file }), context);
    await turnEnd(makeTurnEvent("write"), context);
    assert.match(prompts[0] ?? "", /Mid-run/u);
    assert.deepEqual(readOverseerNotes(base, launch.id), []);
    assert.deepEqual(readFinalNotes(base, launch.id), []);
    assert.deepEqual(notifications(context, base, launch.owner).notices, []);
    fs.appendFileSync(app, "// extra\n".repeat(400));
    await toolResult(toolReceipt("write", { path: file }), context);
    const pending = Promise.resolve(turnEnd(makeTurnEvent("write"), context));
    const pause = await waitForEscalation(escFile);
    assert.equal(pause.findings?.[0]?.excerpt, approved.excerpt);
    resolveActiveEscalation(base, launch, "approved");
    await pending;
    assert.match(
      prompts[1] ?? "",
      /## Prior reviewer findings in this run[\s\S]*#1 observed \[bug\] src\/app.ts/u,
    );
    assert.deepEqual(
      readJudgeCheckpoints(base, launch.id).map((c) =>
        c.outcome === "unavailable" ? -1 : c.noteCount,
      ),
      [2, 0],
    );
    await beforeSettle(settleEvent, context);
    assert.match(prompts[2] ?? "", /at settlement, report if still unresolved/u);
    assert.match(prompts[2] ?? "", /#2 approved \[bug\].*export const retries = 0;/u);
    assert.deepEqual(
      readFinalNotes(base, launch.id).flatMap((group) => group.findings.map((f) => f.excerpt)),
      ["const timeout = 60_000"],
    );
    assert.deepEqual(notifications(context, base, launch.owner).notices, []);
    write(path.join(dir, "result.json"), {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: Date.now(),
    });
    const { notices } = notifications(context, base, launch.owner);
    assert.deepEqual(
      notices.map((n) => n.message.customType),
      ["agent-completion"],
    );
    const content = notices[0]?.message.content;
    assert.ok(typeof content === "string");
    assert.match(content, /Overseer review notes[\s\S]*const timeout = 60_000/u);
    assert.doesNotMatch(content, /retries = 0/u);
    writeLiveOverseer(base, { enabled: true, judge: "off" });
    const disabled = notifications(context, base, launch.owner).notices[0]?.message.content;
    assert.ok(typeof disabled === "string");
    assert.doesNotMatch(disabled, /Overseer review notes/u);
    await beforeSettle(settleEvent, context);
    assert.deepEqual(readFinalNotes(base, launch.id), []);
  },
);

nodeIt(
  "a queued turn invalidates pending settlement notes, even when the next diff is empty",
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, turnEnd, beforeSettle } = await startSentinel(t, repo);
    const note = finding("extra.ts", "export const stray = true;", false);
    const prompts = captureReviewPrompts(context, () => [note]);
    const extra = path.join(repo, note.file);
    fs.writeFileSync(extra, `${note.excerpt}\n`);
    await beforeSettle(settleEvent, context);
    assert.equal(readFinalNotes(base, launch.id).length, 1);
    await turnEnd(makeTurnEvent("read"), context);
    assert.deepEqual(readFinalNotes(base, launch.id), []);
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 2, "the undelivered verdict was not reused");
    assert.equal(readFinalNotes(base, launch.id).length, 1);
    fs.rmSync(extra);
    await turnEnd(makeTurnEvent("bash"), context);
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 2, "the revert left no diff for the reviewer");
    assert.deepEqual(readFinalNotes(base, launch.id), []);
  },
);

nodeIt(
  "steering reuses the blocker and keeps an unresolved companion note eligible for settlement",
  { timeout: 10_000 },
  async (t) => {
    const repo = initGitRepo(t);
    const { base, launch, context, beforeSettle, escFile } = await startSentinel(t, repo, {
      queueCorrections: () => undefined,
    });
    const blocker = finding("src/app.ts", "export const broken = true;");
    const note = finding("src/app.ts", "export const timeout = 1;", false);
    const prompts = captureReviewPrompts(context, () => [blocker, note]);
    const app = path.join(repo, blocker.file);
    fs.writeFileSync(app, `${blocker.excerpt}\n${note.excerpt}\n`);
    for (const id of ["fix", "try-again"]) {
      const pending = Promise.resolve(beforeSettle(settleEvent, context));
      const pause = await waitForEscalation(escFile);
      assert.equal(pause.kind, id === "fix" ? "skeptic" : "final_diff");
      assert.equal(pause.findings?.[0]?.excerpt, blocker.excerpt);
      assert.equal(readFinalNotes(base, launch.id)[0]?.findings[0]?.excerpt, note.excerpt);
      resolveActiveEscalation(base, launch, "steered", { id, prompt: "Remove broken." });
      assert.deepEqual(await pending, { continue: true });
      assert.deepEqual(readFinalNotes(base, launch.id), []);
    }
    assert.equal(prompts.length, 1);
    fs.writeFileSync(app, `${note.excerpt}\n`);
    assert.equal(await beforeSettle(settleEvent, context), undefined);
    assert.match(prompts[1] ?? "", /#1 steered \[bug\].*export const broken/u);
    assert.equal(readFinalNotes(base, launch.id)[0]?.findings[0]?.excerpt, note.excerpt);
  },
);

for (const midRun of [true, false]) {
  nodeIt(
    `approving an unchanged ${midRun ? "mid-run" : "pre-ship"} rejection leaves exactly one final review`,
    { timeout: 10_000 },
    async (t) => {
      const repo = initGitRepo(t);
      const { base, launch, context, beforeSettle, turnEnd, toolResult, escFile } =
        await startSentinel(t, repo, { queueCorrections: () => undefined });
      const blocker = finding("src/app.ts", "export const broken = true;");
      const prompts = captureReviewPrompts(context, () => [blocker]);
      fs.writeFileSync(
        path.join(repo, blocker.file),
        `${blocker.excerpt}\n${"// line\n".repeat(400)}`,
      );
      await toolResult(toolReceipt("write", { path: blocker.file }), context);
      const first = midRun
        ? turnEnd(makeTurnEvent("write"), context)
        : beforeSettle(settleEvent, context);
      const pause = await waitForEscalation(escFile);
      assert.equal(pause.kind, "skeptic");
      resolveActiveEscalation(base, launch, "steered", { id: "fix", prompt: "Fix it." }, pause.id);
      await first;

      const pending = beforeSettle(settleEvent, context);
      const repeated = await waitForEscalation(escFile);
      assert.equal(repeated.kind, "final_diff");
      assert.deepEqual(repeated.findings, pause.findings);
      assert.equal(prompts.length, 1);
      resolveActiveEscalation(base, launch, "approved", undefined, repeated.id);
      await pending;
      await beforeSettle(settleEvent, context);
      assert.equal(prompts.length, midRun ? 2 : 1);
      assert.match(prompts.at(-1) ?? "", /At settlement/u);
    },
  );
}

nodeIt(
  "a steer rejects the exact tree until the child fixes it, even with the reviewer off",
  { timeout: 10_000 },
  async (t) => {
    const repo = initGitRepo(t);
    const corrections: SteerCommand[] = [];
    const { base, launch, context, turnEnd, beforeSettle, escFile } = await startSentinel(t, repo, {
      queueCorrections: (commands) => corrections.push(...commands),
    });
    const bad = "export const a = undefined;";
    const prompts = captureReviewPrompts(context, (prompt) =>
      prompt.includes(`+${bad}`) ? [finding("src/app.ts", bad)] : [],
    );
    const app = path.join(repo, "src/app.ts");
    fs.writeFileSync(app, `${bad}\n`);
    const reject = async (id: string) => {
      const pending = Promise.resolve(beforeSettle(settleEvent, context));
      const pause = await waitForEscalation(escFile);
      const steer = { id, prompt: "Return a number." };
      resolveActiveEscalation(base, launch, "steered", steer, pause.id);
      assert.deepEqual(await pending, { continue: true });
      const resolution = read(
        path.join(runDirectory(base, launch.id), "escalation-resolution.json"),
        escalationResolutionSchema,
      );
      assert.equal(resolution?.escalationId, pause.id);
      assert.equal(resolution.verdict, "steered");
      assert.deepEqual(resolution.steer, steer);
      assert.equal(resolution.diffDigest, undefined);
      assert.equal(corrections.at(-1)?.id, id);
      return pause;
    };
    const first = await reject("fix-value");
    assert.equal(first.kind, "skeptic");
    assert.equal(first.findings?.[0]?.excerpt, bad);
    writeLiveOverseer(base, { enabled: true, judge: "off" });
    // Resuming a failed tool loop must not approve the code that was just rejected.
    await turnEnd(makeErrorTurn(0), context);
    await turnEnd(makeErrorTurn(1), context);
    const resume = Promise.resolve(turnEnd(makeErrorTurn(2), context));
    const errors = await waitForEscalation(escFile);
    assert.equal(errors.kind, "tool_errors");
    assert.equal(errors.diffDigest, first.diffDigest);
    resolveActiveEscalation(base, launch, "approved", undefined, errors.id);
    await resume;
    const again = await reject("still-broken");
    assert.notEqual(again.id, first.id);
    assert.equal(again.kind, "final_diff");
    assert.match(again.summary, /rejected edits are unchanged/u);
    assert.equal(again.diffDigest, first.diffDigest);
    assert.equal(again.since, "entry");
    assert.deepEqual(again.changedFiles, ["src/app.ts"]);
    assert.match(again.diffExcerpt, /-export const a = 1;\n\+export const a = undefined;/u);
    assert.equal(prompts.length, 1);

    fs.writeFileSync(app, "export const a = 42;\n");
    writeLiveOverseer(base, { enabled: true, judge: "auto" });
    assert.equal(await beforeSettle(settleEvent, context), undefined);
    assert.match(prompts[1] ?? "", /-export const a = 1;\n\+export const a = 42;/u);
    assert.deepEqual(
      readJudgeCheckpoints(base, launch.id).map((c) => c.outcome),
      ["flagged", "ok"],
    );
    assert.equal(fs.existsSync(escFile), false);
  },
);

nodeIt("queues the inline correction while paused, before admitting pending steers", async (t) => {
  const repo = initGitRepo(t);
  const order: string[] = [];
  const fixture = await startSentinel(t, repo, {
    overseer: { enabled: true, judge: "off", structuralCheckpoints: true },
    queueCorrections: (commands) => {
      assert.equal(fixture.sentinel.isPaused(), true);
      order.push(...commands.map((command) => command.prompt));
    },
    admitPending: () => {
      assert.equal(fixture.sentinel.isPaused(), false);
      order.push("newer steer");
    },
  });
  fs.writeFileSync(path.join(repo, "fix.txt"), "unfinished\n");
  const pending = Promise.resolve(fixture.beforeSettle(settleEvent, fixture.context));
  const pause = await waitForEscalation(fixture.escFile);
  const correction = { id: "inline", prompt: "fix first" };
  resolveActiveEscalation(fixture.base, fixture.launch, "steered", correction, pause.id);
  assert.deepEqual(await pending, { continue: true });
  assert.deepEqual(order, ["fix first", "newer steer"]);
});

nodeIt(
  "unaddressed steering leaves a published pause open; abort wakes the waiter immediately",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pause-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const stop = new AbortController();
    const pause = new EscalationPause("run");
    const escalation: Escalation = {
      id: "active",
      runId: "run",
      owner: "owner",
      at: Date.now(),
      pauseNumber: 1,
      kind: "tool_errors",
      summary: "Three failed turns.",
      changedFiles: [],
      diffExcerpt: "",
      diffDigest: "non-git",
      since: "entry",
    };
    const launch = makeLaunch(base, base, { id: "run" });
    const file = path.join(runDirectory(base, "run"), "escalation.json");
    const waiting = pause.wait(base, escalation, () => false, { signal: stop.signal });
    try {
      assert.deepEqual(readEscalation(file), escalation);
      enqueue(base, launch, { action: "steer", id: "ordinary", prompt: "Check logs." });
      // Let any filesystem event from the queued command drain before aborting.
      await nextTurn();
      assert.deepEqual(readEscalation(file), escalation);
      const start = performance.now();
      stop.abort();
      assert.deepEqual(await waiting, { verdict: "stopped" });
      assert.ok(performance.now() - start < 500, "stop waited for the directory poll");
      assert.equal(fs.existsSync(file), false);
    } finally {
      stop.abort();
      await waiting;
    }
  },
);

function linkedWorktree(t: TestContext, repo = initGitRepo(t)) {
  const linked = `${fs.realpathSync(repo)}-child`;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("worktree", "add", "-qb", "topic", linked);
  t.after(() => fs.rmSync(linked, { recursive: true, force: true }));
  return { repo, linked, git };
}

function divergentSwitchFixture(t: TestContext, mode: "shared" | "linked") {
  const repo = initGitRepo(t);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("branch", "stack-base");
  git("switch", "-qc", "feature");
  git("config", "branch.feature.gh-merge-base", "stack-base");
  fs.writeFileSync(path.join(repo, "inherited.ts"), "inherited\n");
  git("add", ".");
  git("commit", "-qm", "Inherited");
  const feature = git("rev-parse", "HEAD");
  git("branch", "advance");
  git("switch", "-q", "advance");
  fs.writeFileSync(path.join(repo, "pulled.ts"), "pulled\n");
  git("add", ".");
  git("commit", "-qm", "Pulled");
  git("switch", "-q", "stack-base");
  git("switch", "-qc", "source");
  fs.writeFileSync(path.join(repo, "picked.ts"), "picked\n");
  git("add", ".");
  git("commit", "-qm", "Source");
  let cwd = repo;
  let run: { base: string; launch: Launch } | undefined;
  if (mode === "linked") {
    git("switch", "-q", "stack-base");
    cwd = `${repo}-child`;
    git("worktree", "add", "-q", cwd, "source");
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  } else {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-switch-shared-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, cwd);
    const sibling = makeLaunch(base, cwd, { id: "sibling" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
    run = { base, launch };
  }
  return { repo, cwd, git, feature, run };
}

function onReflogQuery(t: TestContext, action: () => void) {
  const realSpawn = childProcess.spawn;
  let ran = false;
  const spawn = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof realSpawn>) => {
    const [command, commandArgs] = args;
    if (!ran && command === "git" && Array.isArray(commandArgs) && commandArgs.includes("reflog")) {
      ran = true;
      action();
    }
    const result: ReturnType<typeof realSpawn> = Reflect.apply(realSpawn, childProcess, args);
    return result;
  });
  syncBuiltinESMExports();
  return {
    get ran() {
      return ran;
    },
    restore() {
      spawn.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

function trackingWorktrees(t: TestContext, app?: string) {
  const upstream = initGitRepo(t);
  if (app !== undefined) {
    fs.writeFileSync(path.join(upstream, "src/app.ts"), app);
    execFileSync("git", ["commit", "-qam", "Shared starting point"], { cwd: upstream });
  }
  const repo = `${upstream}-shared`;
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", "--origin", "source", upstream, repo]);
  const { linked, git } = linkedWorktree(t, repo);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const advance = () => {
    fs.appendFileSync(path.join(upstream, "sibling.txt"), "unrelated update\n");
    git("-C", upstream, "add", ".");
    git("-C", upstream, "commit", "-qm", "Update");
    git("fetch", "-q", "source");
    git("merge", "--ff-only", "-q", "@{upstream}");
  };
  return {
    repo,
    linked,
    git,
    upstream,
    advance,
    source: git("rev-parse", "--abbrev-ref", "@{upstream}").trim(),
  };
}

async function finalReview(trees: ReviewWorktrees, cwd: string, top: string) {
  for await (const review of trees.reviewAll(cwd)) {
    if (review.top === top) {
      return review;
    }
  }
  return assert.fail(`Missing review for ${top}`);
}

nodeDescribe("Overseer worktree attribution", () => {
  for (const [operation, target] of [
    ["merge", "origin/master"],
    ["rebase", "origin/master"],
    ["merge", "refs/remotes/origin/release"],
  ] as const) {
    nodeIt(`identifies ${operation} onto ${target} without origin/HEAD`, async (t) => {
      const upstream = initGitRepo(t);
      const branch = target === "origin/master" ? "master" : "release";
      execFileSync("git", ["branch", "-M", branch], { cwd: upstream });
      const repo = `${upstream}-clone`;
      t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
      execFileSync("git", ["clone", "-q", "--origin", "origin", upstream, repo]);
      const { linked, git } = linkedWorktree(t, repo);
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(linked);
      fs.writeFileSync(path.join(linked, "src/app.ts"), "local commit\n");
      git("-C", linked, "commit", "-qam", "Local work");
      const advance = () => {
        fs.appendFileSync(path.join(upstream, "outside.txt"), "upstream change\n");
        git("-C", upstream, "add", ".");
        git("-C", upstream, "commit", "-qm", "Concurrent change");
        git("fetch", "-q", "origin");
      };
      advance();
      git("-C", linked, operation, "-q", target);
      // The rebase destination need not still be the remote tip at review time.
      advance();
      git("remote", "set-head", "origin", "--delete");
      fs.writeFileSync(path.join(linked, "pending.txt"), "pending work\n");
      const review = await trees.reviewActive(linked);
      assert.deepEqual(review.full.files, ["pending.txt", "src/app.ts"]);
      assert.match(review.full.diff, /\+local commit/u);
      assert.match(review.full.diff, /\+pending work/u);
      assert.doesNotMatch(review.full.diff, /outside\.txt/u);
      assert.equal(review.focus.diff, review.full.diff);
    });
  }

  for (const update of ["merge", "rebase"]) {
    nodeIt(`excludes incorporated upstream work after a topic ${update}`, async (t) => {
      const { repo, linked, git, upstream, advance, source } = trackingWorktrees(
        t,
        "first\nsecond\nthird\nfourth\nlast\n",
      );
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      await trees.enter(linked);
      const topic = (...args: string[]) => git("-C", linked, ...args);
      fs.writeFileSync(path.join(linked, "feature.txt"), "child commit\n");
      topic("add", ".");
      topic("commit", "-qm", "Implement feature");
      const before = await trees.reviewActive(linked);
      assert.deepEqual(before.full.files, ["feature.txt"]);
      assert.match(before.full.diff, /\+child commit/u);
      await trees.acknowledge(before);

      fs.writeFileSync(
        path.join(upstream, "src/app.ts"),
        "upstream\nsecond\nthird\nfourth\nlast\n",
      );
      advance();
      topic(update, "-q", source);
      topic("push", "-qu", "source", "topic");
      await trees.markActiveTouched({
        type: "tool_result",
        toolName: "bash",
        toolCallId: update,
        input: { command: `git ${update} ${source}` },
        content: [],
        details: undefined,
        isError: false,
      });
      const after = await trees.reviewActive(linked);
      assert.deepEqual(after.full.files, ["feature.txt"]);
      assert.match(after.full.diff, /\+child commit/u);
      assert.deepEqual(after.focus.files, []);
      assert.equal(after.focus.diff, "");
      assert.deepEqual([...after.checkout.shellFiles], []);

      fs.writeFileSync(path.join(linked, "unrelated.txt"), "child scope creep\n");
      topic("add", "unrelated.txt");
      topic("commit", "-qm", "Unrelated edit");
      fs.writeFileSync(path.join(linked, "src/app.ts"), "upstream\nsecond\nthird\nfourth\nlocal\n");
      fs.writeFileSync(path.join(linked, "new.txt"), "untracked\n");
      const review = await finalReview(trees, linked, linked);
      assert.deepEqual(review.full.files, [
        "feature.txt",
        "new.txt",
        "src/app.ts",
        "unrelated.txt",
      ]);
      assert.deepEqual(review.focus.files, ["new.txt", "src/app.ts", "unrelated.txt"]);
      for (const { diff } of [review.full, review.focus]) {
        assert.match(diff, /\+child scope creep/u);
        assert.match(diff, /\+local/u);
        assert.match(diff, /\+untracked/u);
        assert.doesNotMatch(diff, /\+upstream|sibling\.txt/u);
      }
      assert.deepEqual(await trees.changedFiles(linked), review.full.files);
    });
  }

  nodeIt("keeps committed and pending work without a remote or upstream", async (t) => {
    const repo = initGitRepo(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-outside-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    await trees.select(outside);
    const nonGit = await trees.reviewActive(outside);
    assert.deepEqual(nonGit.full.files, []);
    assert.equal(nonGit.full.diff, "");
    await trees.select(repo);
    fs.writeFileSync(path.join(repo, "src/app.ts"), "local commit\n");
    execFileSync("git", ["commit", "-qam", "Local work"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "pending.txt"), "pending work\n");
    const review = await trees.reviewActive(repo);
    assert.deepEqual(review.full.files, ["pending.txt", "src/app.ts"]);
    assert.match(review.full.diff, /\+local commit/u);
    assert.match(review.full.diff, /\+pending work/u);
    assert.equal(review.focus.diff, review.full.diff);
  });

  nodeIt("recognizes a topic restacked on a different remote branch before pushing", async (t) => {
    const { linked, git, repo, advance } = trackingWorktrees(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(linked);
    advance();
    // A sibling checkout's push shares the remote reflog with the topic.
    git("switch", "-qc", "dependency");
    fs.writeFileSync(path.join(repo, "dependency.txt"), "other branch\n");
    git("add", ".");
    git("commit", "-qm", "Change dependency");
    git("push", "-q", "source", "dependency");
    const dependency = git("rev-parse", "source/dependency").trim();
    git("-C", linked, "reset", "-q", "--hard", dependency);
    fs.writeFileSync(path.join(linked, "src/app.ts"), "local commit\n");
    git("-C", linked, "commit", "-qam", "Topic work");
    git("-C", linked, "push", "-qu", "source", "topic");
    const review = await trees.reviewActive(linked);
    assert.deepEqual(review.full.files, ["src/app.ts"]);
    assert.match(review.full.diff, /\+local commit/u);
    assert.equal(review.focus.diff, review.full.diff);
    git("update-ref", "-d", "refs/remotes/source/dependency");
    fs.writeFileSync(path.join(linked, "extra.txt"), "child scope creep\n");
    git("-C", linked, "add", ".");
    git("-C", linked, "commit", "-qm", "More topic work");
    const later = await trees.reviewActive(linked);
    assert.deepEqual(later.full.files, ["extra.txt", "src/app.ts"]);
    assert.match(later.full.diff, /\+child scope creep/u);
  });

  nodeIt("a later upstream merge supersedes a reset to a dependency it contains", async (t) => {
    const { linked, git, upstream, advance, source } = trackingWorktrees(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(linked);
    advance();
    git("-C", upstream, "branch", "dependency");
    git("fetch", "-q", "source");
    git("-C", linked, "reset", "-q", "--hard", "source/dependency");
    fs.writeFileSync(path.join(linked, "src/app.ts"), "child work\n");
    git("-C", linked, "commit", "-qam", "Topic work");
    const before = await trees.reviewActive(linked);
    assert.deepEqual(before.full.files, ["src/app.ts"]);
    await trees.acknowledge(before);
    advance();
    // A merge by object ID does not name the upstream branch in the reflog.
    const tip = git("rev-parse", source).trim();
    git("-C", linked, "merge", "--no-edit", "-q", tip);
    fs.writeFileSync(path.join(linked, "pending.txt"), "new child edit\n");
    const review = await trees.reviewActive(linked);
    assert.deepEqual(review.full.files, ["pending.txt", "src/app.ts"]);
    assert.deepEqual(review.focus.files, ["pending.txt"]);
    assert.match(review.full.diff, /\+child work/u);
    assert.match(review.focus.diff, /\+new child edit/u);
    assert.equal(review.checkout.comparisonBase?.commit, tip);
  });

  nodeIt("a named merge excludes the dependency pushed by a sibling checkout", async (t) => {
    const { linked, git, repo } = trackingWorktrees(t);
    const topic = (...args: string[]) => git("-C", linked, ...args);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(linked);
    fs.writeFileSync(path.join(linked, "src/app.ts"), "child work\n");
    topic("commit", "-qam", "Topic work");
    git("switch", "-qc", "dependency");
    fs.writeFileSync(path.join(repo, "dependency.txt"), "sibling work\n");
    git("add", ".");
    git("commit", "-qm", "Dependency work");
    git("push", "-q", "source", "dependency");
    const dependency = git("rev-parse", "HEAD").trim();
    topic("merge", "--no-edit", "-q", "source/dependency");
    fs.writeFileSync(path.join(linked, "pending.txt"), "pending work\n");
    const review = await trees.reviewActive(linked);
    assert.deepEqual(review.full.files, ["pending.txt", "src/app.ts"]);
    assert.equal(review.focus.diff, review.full.diff);
    assert.match(review.full.diff, /\+child work/u);
    assert.match(review.full.diff, /\+pending work/u);
    assert.equal(review.checkout.comparisonBase?.commit, dependency);
  });

  nodeIt(
    "reviews just the local hunks after an untracked topic rebases with autostash",
    async (t) => {
      const base = "first\nsecond\nthird\nfourth\nlast\n";
      const { linked, git, upstream, advance, source } = trackingWorktrees(t, base);
      const { context, toolResult, turnEnd, beforeSettle, changedFiles } = await startSentinel(
        t,
        linked,
      );
      const prompts = captureReviewPrompts(context);
      const shell = async (command: string) => {
        await toolResult(
          {
            type: "tool_result",
            toolName: "bash",
            toolCallId: command,
            input: { command },
            content: [],
            details: undefined,
            isError: false,
          },
          context,
        );
        await turnEnd(makeTurnEvent("bash"), context);
      };
      fs.writeFileSync(path.join(linked, "src/app.ts"), base.replace("last", "local hunk"));
      fs.writeFileSync(path.join(linked, "local.txt"), "untracked work\n");
      await toolResult(toolReceipt("write", { path: "src/app.ts" }), context);
      await turnEnd(makeTurnEvent("write"), context);
      fs.writeFileSync(path.join(upstream, "src/app.ts"), base.replace("first", "upstream hunk"));
      advance();
      git("-C", linked, "rebase", "--autostash", source);
      await shell(`git rebase --autostash ${source}`);
      assert.deepEqual(await changedFiles(linked), ["local.txt", "src/app.ts"]);
      git("-C", linked, "commit", "-qam", "Keep the local hunk");
      git("-C", linked, "add", "local.txt");
      git("-C", linked, "commit", "-qm", "Include the new file");
      git("-C", linked, "push", "-qu", "source", "topic");
      await shell("git push -u source topic");
      await beforeSettle(settleEvent, context);
      assert.equal(prompts.length, 1);
      const prompt = prompts[0] ?? "";
      assert.match(prompt, /\+local hunk/u);
      assert.match(prompt, /\+untracked work/u);
      assert.doesNotMatch(prompt, /\+upstream hunk|sibling\.txt/u);
      assert.deepEqual(await changedFiles(linked), ["local.txt", "src/app.ts"]);
    },
  );

  nodeIt("a rebased topic still includes replayed local commits after push", async (t) => {
    const { linked, git, advance, source } = trackingWorktrees(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(linked);
    fs.writeFileSync(path.join(linked, "src/app.ts"), "local commit\n");
    git("-C", linked, "commit", "-qam", "Local work");
    advance();
    git("-C", linked, "rebase", "-q", source);
    git("-C", linked, "push", "-qu", "source", "topic");
    const review = await trees.reviewActive(linked);
    assert.match(review.full.diff, /\+local commit/u);
    assert.equal(shouldRunSkeptic(review, true), true);
  });

  for (const checkpoint of ["explicit base", "approval", "rejection"]) {
    nodeIt(`a rebased topic preserves the ${checkpoint}`, async (t) => {
      const { linked, git, advance, source } = trackingWorktrees(t);
      const trees = new ReviewWorktrees([], new AbortController().signal);
      const original = git("rev-parse", "HEAD").trim();
      if (checkpoint === "explicit base") {
        git("config", "branch.topic.gh-merge-base", original);
      }
      await trees.select(linked);
      fs.writeFileSync(path.join(linked, "src/app.ts"), "pending change\n");
      const before = await trees.reviewActive(linked);
      if (checkpoint === "approval") {
        await trees.acknowledge(before);
      } else if (checkpoint === "rejection") {
        trees.markRejected(before);
      }
      advance();
      git("-C", linked, "rebase", "-q", "--autostash", source);
      const review = await trees.reviewActive(linked);
      assert.match(review.full.diff, /\+pending change/u);
      if (checkpoint === "approval") {
        assert.deepEqual(review.focus.files, []);
        assert.equal(review.checkout.acknowledged, true);
      } else if (checkpoint === "rejection") {
        assert.equal(review.checkout.rejection?.identity, before.identity);
      } else {
        assert.equal(review.snapshot.base?.commit, original);
        assert.match(review.full.diff, /\+unrelated update/u);
      }
    });
  }

  nodeIt(
    "reviews only the child's linked commit when a sibling fast-forwards the launch checkout",
    async (t) => {
      const { repo, linked, git, advance } = trackingWorktrees(t);
      const { context, toolResult, turnEnd, beforeSettle, changedFiles } = await startSentinel(
        t,
        repo,
      );
      const prompts = captureReviewPrompts(context);
      const child = { ...context, cwd: linked };
      const event = {
        type: "tool_result" as const,
        content: [],
        details: undefined,
        isError: false,
      };
      git("status", "--short");
      await toolResult(
        {
          ...event,
          toolName: "bash",
          toolCallId: "status",
          input: { command: "git status --short" },
        },
        context,
      );
      await turnEnd(makeTurnEvent("bash"), context);
      await toolResult(
        { ...event, toolName: "change_dir", toolCallId: "move", input: { path: linked } },
        child,
      );
      advance();
      fs.writeFileSync(path.join(linked, "src/app.ts"), "child implementation\n");
      git("-C", linked, "commit", "-qam", "Implement feature");
      await toolResult(
        {
          ...event,
          toolName: "bash",
          toolCallId: "commit",
          input: { command: "git commit -am 'Implement feature'" },
        },
        child,
      );
      await turnEnd(makeTurnEvent("bash"), child);
      await beforeSettle(settleEvent, child);
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /\+child implementation/u);
      assert.doesNotMatch(prompts[0] ?? "", /sibling\.txt/u);
      assert.deepEqual(await changedFiles(linked), ["src/app.ts"]);
    },
  );

  nodeIt(
    "recognizes a fetched successor after removing an unchanged linked checkout",
    async (t) => {
      const { repo, linked, git, advance } = trackingWorktrees(t);
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      await trees.select(linked);
      await trees.reviewTurn(linked);
      advance();
      advance();
      await trees.select(repo);
      git("worktree", "remove", linked);
      git("branch", "-D", "topic");
      assert.equal(await trees.changedFiles(repo), undefined);
      const reviews = [];
      for await (const review of trees.reviewAll(repo)) {
        reviews.push(review.full.files);
      }
      assert.deepEqual(reviews, [[]]);
    },
  );

  for (const base of ["entry", "upstream tip", "intermediate upstream commit"]) {
    nodeIt(`a tracked fast-forward does not excuse lost local work on the ${base}`, async (t) => {
      const { linked, git, advance } = trackingWorktrees(t);
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(linked);
      advance();
      if (base !== "entry") {
        git("-C", linked, "merge", "--ff-only", "-q", git("branch", "--show-current").trim());
      }
      if (base === "intermediate upstream commit") {
        advance();
      }
      fs.writeFileSync(path.join(linked, "src/app.ts"), "unreviewed work\n");
      git("-C", linked, "commit", "-qam", "Local change");
      git("worktree", "remove", linked);
      git("branch", "-D", "topic");
      const review = await finalReview(trees, linked, linked);
      assert.deepEqual(review.full.files, [UNREADABLE_DIFF_MARKER]);
      assert.equal(shouldSkipFinalPause(review, false, false), false);
    });
  }

  nodeIt("infers shell edits from the refreshed checkout, not the fetched files", async (t) => {
    const { repo, git, advance } = trackingWorktrees(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(repo);
    const shell = (command: string) =>
      trees.markActiveTouched({
        type: "tool_result",
        toolName: "bash",
        toolCallId: command,
        input: { command },
        content: [],
        details: undefined,
        isError: false,
      });
    advance();
    git("status", "--short");
    await shell("git status --short");
    const updated = await trees.reviewActive(repo);
    assert.deepEqual(updated.focus.files, []);
    assert.equal(shouldRunSkeptic(updated, true), false);
    const script = "require('node:fs').writeFileSync('generated', 'output')";
    execFileSync(process.execPath, ["-e", script], { cwd: repo });
    await shell(`node -e "${script}"`);
    const review = await trees.reviewActive(repo);
    assert.deepEqual([...review.checkout.shellFiles], ["generated"]);
    assert.deepEqual(review.full.files, ["generated"]);
    assert.equal(shouldRunSkeptic(review, true), true);
  });

  nodeIt("keeps local commits even after a push updates the remote-tracking ref", async (t) => {
    const { repo, git, upstream } = trackingWorktrees(t);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(repo);
    fs.writeFileSync(path.join(repo, "src/app.ts"), "local commit\n");
    git("commit", "-qam", "Local change");
    git("-C", upstream, "switch", "--detach", "-q");
    git("push", "-q", "source", "HEAD");
    assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "@{upstream}"));
    assert.deepEqual((await trees.reviewActive(repo)).full.files, ["src/app.ts"]);
  });

  nodeIt("a push to a named non-tracking merge source cannot hide the child's merge", async (t) => {
    const { linked, git, upstream, source } = trackingWorktrees(t);
    const topic = (...args: string[]) => git("-C", linked, ...args);
    topic("branch", "--set-upstream-to", source);
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(linked);
    fs.writeFileSync(path.join(linked, "src/app.ts"), "child work\n");
    topic("commit", "-qam", "Topic work");
    git("-C", upstream, "switch", "-qc", "review");
    fs.writeFileSync(path.join(upstream, "outside.txt"), "other work\n");
    git("-C", upstream, "add", ".");
    git("-C", upstream, "commit", "-qm", "Concurrent change");
    git("-C", upstream, "switch", "--detach", "-q");
    topic("fetch", "-q", "source");
    const fetched = topic("rev-parse", "source/review").trim();
    topic("merge", "--no-edit", "-q", "source/review");
    topic("push", "-q", "source", "HEAD:review");
    assert.equal(topic("rev-parse", "--abbrev-ref", "@{upstream}").trim(), source);
    const review = await trees.reviewActive(linked);
    assert.deepEqual(review.full.files, ["src/app.ts"]);
    assert.match(review.full.diff, /\+child work/u);
    assert.equal(review.focus.diff, review.full.diff);
    assert.equal(review.checkout.comparisonBase?.commit, fetched);
  });

  for (const destination of ["same-name", "differently named"]) {
    nodeIt(
      `retains child work after a merge and push to a ${destination} tracking branch`,
      async (t) => {
        const { repo, git, upstream, source } = trackingWorktrees(t);
        const remoteBranch = git("branch", "--show-current").trim();
        if (destination === "differently named") {
          git("branch", "-m", "local-topic");
        }
        const trees = new ReviewWorktrees([], new AbortController().signal);
        await trees.select(repo);
        fs.writeFileSync(path.join(repo, "src/app.ts"), "child commit\n");
        git("commit", "-qam", "Local change");
        fs.writeFileSync(path.join(upstream, "outside.txt"), "upstream change\n");
        git("-C", upstream, "add", ".");
        git("-C", upstream, "commit", "-qm", "Concurrent change");
        git("-C", upstream, "switch", "--detach", "-q");
        git("fetch", "-q", "source");
        const fetched = git("rev-parse", source).trim();
        git("merge", "--no-edit", "-q");
        git("push", "-q", "source", `HEAD:${remoteBranch}`);
        assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "@{upstream}"));
        const review = await trees.reviewActive(repo);
        assert.deepEqual(review.full.files, ["src/app.ts"]);
        assert.match(review.full.diff, /\+child commit/u);
        assert.equal(review.focus.diff, review.full.diff);
        assert.equal(review.checkout.comparisonBase?.commit, fetched);
      },
    );
  }

  nodeIt("keeps paths relative after removing a worktree under a symlinked parent", async (t) => {
    const { repo, linked, git } = linkedWorktree(t);
    const alias = path.join(repo, "alias");
    fs.symlinkSync(path.dirname(linked), alias, "dir");
    const cwd = path.join(alias, path.basename(linked));
    const { signal } = new AbortController();
    const base = await captureSnapshot(cwd, [], signal);
    fs.writeFileSync(path.join(cwd, "a.txt"), "new file\n");
    git("-C", cwd, "add", "a.txt");
    git("-C", cwd, "commit", "-qm", "Add file");
    const clean = await captureSnapshot(cwd, [], signal);
    assert.equal(clean.topLevel, linked);
    git("worktree", "remove", linked);
    git("branch", "-D", "topic");

    const retired = await captureSnapshot(cwd, [], signal, clean);
    assert.equal(retired.retired, true);
    const delta = await diffSnapshots(cwd, base, retired, { signal, excerptLimit: 3000 });
    assert.equal(delta.unreadable, false);
    assert.deepEqual(delta.files, ["a.txt"]);
  });

  nodeIt("reviews the exact committed patch after clean linked worktree removal", async (t) => {
    const { repo, linked, git } = linkedWorktree(t);
    const { signal } = new AbortController();
    const trees = new ReviewWorktrees([], signal);
    const src = path.join(linked, "src");
    const entry = (await trees.select(src)).snapshot;
    fs.writeFileSync(path.join(src, "app.ts"), "export const a = 2;\n");
    git("-C", linked, "commit", "-qam", "Implement feature");
    const patch = git("diff", "HEAD", "topic");
    const committed = (await trees.select(src)).snapshot;
    await trees.select(repo);
    git("merge", "--no-ff", "-qm", "Merge feature", "topic");
    git("worktree", "remove", linked);
    git("branch", "-D", "topic");

    const retired = await captureSnapshot(src, [], signal, committed);
    assert.deepEqual(retired, { ...committed, retired: true });
    assert.equal(await stillClean(retired, signal), true);
    const delta = await diffSnapshots(src, entry, retired, { signal, excerptLimit: 3000 });
    assert.deepEqual(delta.files, ["app.ts"]);
    assert.equal(delta.unreadable, false);
    assert.equal(delta.diff, patch);

    const review = await finalReview(trees, repo, linked);
    assert.equal(review.full.diff, patch);
    assert.equal(review.focus.diff, patch);
    assert.equal(shouldRunSkeptic(review, true), true);
    assert.equal(shouldSkipFinalPause(review, false, false), true);
    assert.equal(shouldSkipFinalPause(review, true, false), false);
    await trees.acknowledge(review);
    const approved = await finalReview(trees, repo, linked);
    assert.deepEqual(approved.focus.files, []);
    assert.equal(shouldRunSkeptic(approved, true), true);
    assert.equal(shouldSkipFinalPause(approved, false, true), true);
    assert.deepEqual(await trees.changedFiles(repo), ["src/app.ts"]);
  });

  nodeIt(
    "runs final Skeptic once after a cleanup shell turn removes the active worktree",
    async (t) => {
      const { linked, git } = linkedWorktree(t);
      const { context, turnEnd, toolResult, beforeSettle, changedFiles, escFile } =
        await startSentinel(t, linked);
      const prompts = captureReviewPrompts(context);
      fs.writeFileSync(path.join(linked, "src/app.ts"), "export const a = 42;\n");
      git("-C", linked, "commit", "-qam", "Implement feature");
      await toolResult(
        toolReceipt("bash", { command: "git commit -am 'Implement feature'" }),
        context,
      );
      await turnEnd(makeTurnEvent("bash"), context);
      git("worktree", "remove", linked);
      await toolResult(
        {
          type: "tool_result",
          toolName: "bash",
          toolCallId: "cleanup",
          input: { command: `git worktree remove ${linked}` },
          content: [],
          details: undefined,
          isError: false,
        },
        context,
      );
      await turnEnd(makeTurnEvent("bash"), context);
      let settled = false;
      const final = Promise.resolve(beforeSettle(settleEvent, context)).finally(() => {
        settled = true;
      });
      await waitFor(() => settled || fs.existsSync(escFile), "settlement or false cleanup pause");
      assert.equal(settled, true);
      await final;
      await beforeSettle(settleEvent, context);
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /-export const a = 1;\n\+export const a = 42;/u);
      assert.equal(fs.existsSync(escFile), false);
      assert.deepEqual(await changedFiles(linked), ["src/app.ts"]);
    },
  );

  for (const ref of ["tag", "branch"]) {
    nodeIt(`does not trust an uncaptured amend kept by a local ${ref}`, async (t) => {
      const { linked, git } = linkedWorktree(t);
      git("-C", linked, "commit", "--allow-empty", "-qm", "Captured commit");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(linked);
      fs.writeFileSync(path.join(linked, "src/app.ts"), "amended work\n");
      git("-C", linked, "commit", "--amend", "-qam", "Unreviewed change");
      git(ref, "keep-amend", "topic");
      git("worktree", "remove", linked);
      git("branch", "-D", "topic");
      const review = await finalReview(trees, linked, linked);
      assert.deepEqual(review.focus.files, [UNREADABLE_DIFF_MARKER]);
      assert.equal(shouldSkipFinalPause(review, false, false), false);
    });
  }

  for (const loss of [
    "standalone",
    "dirty",
    "unpruned admin",
    "advanced branch",
    "advanced origin",
    "deleted branch",
    "detached HEAD",
    "detached after capture",
    "amended then deleted",
    "pruned tree",
  ]) {
    nodeIt(`fails closed after worktree loss: ${loss}`, async (t) => {
      const { repo, linked, git } = linkedWorktree(t);
      const cwd = loss === "standalone" ? fs.realpathSync(repo) : linked;
      if (loss === "detached HEAD") {
        git("-C", linked, "switch", "-q", "--detach");
      }
      if (loss === "amended then deleted" || loss === "advanced origin") {
        git("-C", linked, "commit", "--allow-empty", "-qm", "Captured commit");
      }
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      if (loss === "detached after capture") {
        git("-C", linked, "switch", "-q", "--detach");
      }
      if (loss === "advanced origin") {
        git("worktree", "remove", linked);
        git("update-ref", "refs/remotes/origin/topic", "HEAD");
      } else if (loss === "standalone" || loss === "unpruned admin") {
        fs.rmSync(cwd, { recursive: true });
      } else {
        fs.writeFileSync(path.join(linked, "src/app.ts"), "unreviewed\n");
        if (loss === "dirty") {
          await trees.select(cwd);
        } else {
          const amend = loss === "amended then deleted" ? ["--amend"] : [];
          git("-C", linked, "commit", ...amend, "-qam", "Unreviewed change");
          if (loss === "pruned tree") {
            await trees.select(cwd);
          }
        }
        git("worktree", "remove", "--force", linked);
        if (["deleted branch", "amended then deleted", "pruned tree"].includes(loss)) {
          git("branch", "-D", "topic");
        }
        if (loss === "pruned tree") {
          git("prune", "--expire=now");
        }
      }
      const review = await finalReview(trees, cwd, cwd);
      assert.equal(review.full.unreadable, true);
      assert.deepEqual(review.focus.files, [UNREADABLE_DIFF_MARKER]);
      assert.equal(shouldSkipFinalPause(review, false, false), false);
    });
  }

  nodeIt(
    "reuses clean trees only while the checkout, branch configuration and operation stay unchanged",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      const branch = git("branch", "--show-current");
      const signal = new AbortController().signal;
      const trees = new ReviewWorktrees([], signal);
      const initial = (await trees.select(repo)).snapshot;
      const repeated = (await trees.select(repo)).snapshot;
      assert.deepEqual(repeated, initial);
      const include = path.join(repo, ".git", "branch-config");
      git("config", "include.path", include);
      git("config", "--file", include, `branch.${branch}.gh-merge-base`, "HEAD");
      assert.equal((await trees.select(repo)).snapshot.base?.commit, git("rev-parse", "HEAD"));
      git("config", "--unset", "include.path");
      assert.equal((await trees.select(repo)).snapshot.base, undefined);
      const marker = path.join(repo, ".git", "CHERRY_PICK_HEAD");
      fs.writeFileSync(marker, `${git("rev-parse", "HEAD")}\n`);
      assert.equal((await trees.select(repo)).snapshot.intermediate, "cherry-pick in progress");
      fs.unlinkSync(marker);
      await trees.select(repo);
      fs.writeFileSync(path.join(repo, "external"), "one\n");
      const first = await trees.reviewActive(repo);
      assert.deepEqual(first.focus.files, ["external"]);
      fs.writeFileSync(path.join(repo, "external"), "two\n");
      assert.notEqual((await trees.reviewActive(repo)).snapshot.tree, first.snapshot.tree);
    },
  );
  nodeIt(
    "batches metadata without changing the index, branch or working-tree evidence",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      const signal = new AbortController().signal;
      const head = git("rev-parse", "HEAD");
      const branch = git("branch", "--show-current");
      const cleanTree = git("rev-parse", "HEAD^{tree}");
      const spawn = t.mock.method(childProcess, "spawn");
      syncBuiltinESMExports();
      try {
        const capture = async () => {
          spawn.mock.resetCalls();
          const snapshot = await captureSnapshot(path.join(repo, "src"), [], signal);
          assert.equal(snapshot.head, head);
          assert.equal(snapshot.unreadable, false);
          assert.ok(spawn.mock.calls.filter(({ arguments: [cmd] }) => cmd === "git").length <= 5);
          return snapshot;
        };
        const clean = await capture();
        assert.equal(clean.branch, branch);
        assert.equal(clean.tree, cleanTree);
        fs.writeFileSync(path.join(repo, "staged"), "staged\n");
        git("add", "staged");
        fs.writeFileSync(path.join(repo, "src/app.ts"), "unstaged\n");
        fs.writeFileSync(path.join(repo, "untracked"), "new\n");
        const status = git("status", "--short");
        const dirty = await capture();
        assert.equal(git("status", "--short"), status);
        assert.deepEqual(
          (await diffSnapshots(repo, clean, dirty, { excerptLimit: 0, signal })).files,
          ["src/app.ts", "staged", "untracked"],
        );
        git("switch", "--detach", "-q");
        const detached = await capture();
        assert.equal(detached.branch, undefined);
        assert.equal(detached.tree, dirty.tree);
        const nonGit = await captureSnapshot(os.tmpdir(), [], signal);
        assert.equal(nonGit.isGit, false);
        assert.equal(nonGit.unreadable, false);
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );

  nodeIt("only reuses a completed final scan until another tool runs", async (t) => {
    const repo = initGitRepo(t);
    const { beforeSettle, context, toolResult, changedFiles } = await startSentinel(t, repo);
    await beforeSettle(settleEvent, context);
    const spawn = t.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    try {
      assert.equal(await changedFiles(repo), undefined);
      assert.equal(
        spawn.mock.calls.filter(({ arguments: [cmd] }) => cmd === "git").length,
        1,
        "only verify clean status after settlement hooks",
      );
      await beforeSettle(settleEvent, context);
      fs.writeFileSync(path.join(repo, "extension.txt"), "after review without a tool\n");
      assert.deepEqual(await changedFiles(repo), ["extension.txt"]);
      fs.unlinkSync(path.join(repo, "extension.txt"));
      await beforeSettle(settleEvent, context);
      fs.writeFileSync(path.join(repo, "late.txt"), "after review\n");
      await toolResult(
        {
          type: "tool_result",
          toolName: "write",
          toolCallId: "late",
          input: { path: "late.txt", content: "after review\n" },
          content: [],
          details: undefined,
          isError: false,
        },
        context,
      );
      assert.deepEqual(await changedFiles(repo), ["late.txt"]);
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });

  nodeIt(
    "keeps the original diff when a single tool call creates a branch and commits",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 2;\n");
      await trees.acknowledge(await trees.reviewActive(repo));

      git("switch", "-qc", "feature");
      fs.writeFileSync(path.join(repo, "feature.txt"), "committed edit\n");
      git("add", ".");
      git("commit", "-qm", "Implement feature");
      const review = await trees.reviewActive(repo);
      assert.deepEqual(review.full.files, ["feature.txt", "src/app.ts"]);
      assert.deepEqual(review.focus.files, ["feature.txt"]);
      assert.equal(review.checkout.acknowledged, true);
      assert.deepEqual(await trees.changedFiles(repo), ["feature.txt", "src/app.ts"]);

      trees.markRejected(review);
      git("config", "branch.feature.gh-merge-base", "HEAD~1");
      const reset = await trees.reviewActive(repo);
      assert.equal(reset.checkout.since, "base");
      assert.equal(reset.checkout.rejection?.identity, review.identity);
    },
  );

  nodeIt(
    "switching to a different branch tip resets entry without losing edits made before the next snapshot",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("branch", "destination");
      fs.writeFileSync(path.join(repo, "old-only.txt"), "unrelated commit\n");
      git("add", ".");
      git("commit", "-qm", "Old branch only");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      git("checkout", "-q", "destination");
      fs.writeFileSync(path.join(repo, "new.txt"), "child edit\n");
      const review = await trees.reviewActive(repo);
      assert.deepEqual(review.full.files, ["new.txt"]);
      assert.deepEqual(review.focus.files, ["new.txt"]);
      assert.deepEqual(await trees.changedFiles(repo), ["new.txt"]);
    },
  );

  for (const mode of ["shared", "linked"] as const) {
    for (const [scenario, command, expected, added] of [
      ["a clean switch", "git switch feature", undefined, undefined],
      [
        "an uncommitted switch edit",
        "git switch feature && printf 'dirty\\n' > new.ts",
        "new.ts",
        "dirty",
      ],
      [
        "a committed switch edit",
        "git switch feature && printf 'fixed\\n' > new.ts && git add new.ts && git commit -qm fixed",
        "new.ts",
        "fixed",
      ],
      [
        "a cherry-picked switch edit",
        "git switch feature && git cherry-pick source",
        "picked.ts",
        "picked",
      ],
      [
        "a zero-commit reset and cherry-picked switch edit",
        "git switch feature && git reset --hard HEAD && git cherry-pick source",
        "picked.ts",
        "picked",
      ],
      [
        "a no-op self-checkout commit",
        "git switch feature && printf 'fixed\\n' > new.ts && git add new.ts && git commit -qm fixed && git switch feature",
        "new.ts",
        "fixed",
      ],
      [
        "a reset --hard switch",
        "git switch feature && git reset --hard HEAD~1",
        undefined,
        undefined,
      ],
      [
        "a fast-forward pull switch",
        "git switch feature && git pull --ff-only . advance >/dev/null 2>&1",
        undefined,
        undefined,
      ],
    ] as const) {
      nodeIt(
        `divergent PR-branch switch in a ${mode} checkout preserves ${scenario} without inherited work`,
        async (t) => {
          const { cwd, feature, run } = divergentSwitchFixture(t, mode);
          const trees = new ReviewWorktrees([], new AbortController().signal, run);
          const initial = await trees.select(cwd);
          if (mode === "linked") {
            assert.notEqual(initial.snapshot.gitDir, initial.snapshot.commonGitDir);
          }
          const input = { command };
          await trees.beginMutation(
            { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
            cwd,
          );
          execFileSync("bash", ["-c", command], { cwd });
          await trees.markActiveTouched({
            ...toolReceipt("bash", input),
            toolCallId: "switch",
          });
          const review = await trees.reviewActive(cwd);
          assert.deepEqual(review.focus.files, expected === undefined ? [] : [expected]);
          assert.deepEqual(
            await trees.changedFiles(cwd),
            expected === undefined ? undefined : [expected],
          );
          assert.equal(shouldRunSkeptic(review, true), expected !== undefined);
          if (expected === undefined) {
            assert.equal(shouldSkipFinalPause(review, false, true), true);
          } else {
            assert.equal(review.checkout.entry.head, feature);
            assert.match(review.focus.diff, new RegExp(`\\+${added}`, "u"));
            assert.doesNotMatch(review.focus.diff, /inherited\.ts|inherited/u);
            if (scenario === "a cherry-picked switch edit") {
              const at = (...args: string[]) =>
                execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
              assert.equal(at("rev-parse", "source:picked.ts"), at("rev-parse", "HEAD:picked.ts"));
              assert.equal(review.checkout.shellWindows.get("picked.ts")?.confirmed, true);
            }
          }
        },
      );
    }
  }

  nodeIt(
    "attributes a divergent switch and commit after a pre-observation source checkout",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("branch", "feature");
      fs.writeFileSync(path.join(repo, "main.txt"), "main\n");
      git("add", ".");
      git("commit", "-qm", "Main move");
      git("switch", "-qc", "source");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      const command =
        "git switch feature && printf 'new\\n' > new.ts && git add new.ts && git commit -qm fixed";
      const input = { command };
      await trees.beginMutation(
        { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
        repo,
      );
      execFileSync("bash", ["-c", command], { cwd: repo });
      await trees.markActiveTouched({
        ...toolReceipt("bash", input),
        toolCallId: "switch",
      });
      const review = await trees.reviewActive(repo);
      assert.equal(review.snapshot.branch, "feature");
      assert.deepEqual(review.focus.files, ["new.ts"]);
      assert.doesNotMatch(review.focus.diff, /main\.txt/u);
      assert.deepEqual(await trees.changedFiles(repo), ["new.ts"]);
    },
  );

  nodeIt(
    "does not attribute a historical commit when a shell resets back to a previous feature visit",
    async (t) => {
      const { cwd } = divergentSwitchFixture(t, "linked");
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      git("switch", "-q", "feature");
      fs.writeFileSync(path.join(cwd, "c.txt"), "historical C\n");
      git("add", ".");
      git("commit", "-qm", "C");
      fs.writeFileSync(path.join(cwd, "d.txt"), "historical D\n");
      git("add", ".");
      git("commit", "-qm", "D");
      git("switch", "-q", "source");
      git("config", "--unset", "branch.feature.gh-merge-base");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      execFileSync("bash", ["-c", "git switch feature && git reset --hard HEAD~1"], { cwd });
      const review = await trees.reviewActive(cwd);
      assert.equal(review.checkout.entry.head, review.snapshot.head);
      assert.deepEqual(review.focus.files, []);
      assert.deepEqual(review.full.files, []);
      assert.equal(shouldRunSkeptic(review, true), false);
      assert.equal(await trees.changedFiles(cwd), undefined);
    },
  );

  for (const [switches, branch] of [
    ["git switch -c temp && git switch feature", "feature"],
    ["git switch -c temp && git reset --hard HEAD && git switch feature", "feature"],
    ["git switch --detach origin/feature && git switch -c fix", "fix"],
    ["git switch --detach origin/temp && git switch feature", "feature"],
    [
      "git switch --detach origin/temp && printf 'stray\\n' > stray.ts && git add stray.ts && git commit -qm stray && git switch feature",
      "feature",
    ],
  ] satisfies [string, string][]) {
    nodeIt(`preserves a cherry-pick after ${switches}`, async (t) => {
      const { cwd, git, feature } = divergentSwitchFixture(t, "linked");
      git("update-ref", "refs/remotes/origin/feature", feature);
      git("update-ref", "refs/remotes/origin/temp", "advance");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      const command = `${switches} && git cherry-pick source`;
      const input = { command };
      await trees.beginMutation(
        { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
        cwd,
      );
      execFileSync("bash", ["-c", command], { cwd });
      await trees.markActiveTouched({
        ...toolReceipt("bash", input),
        toolCallId: "switch",
      });
      const review = await trees.reviewActive(cwd);
      assert.equal(review.snapshot.branch, branch);
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["picked.ts"]);
      assert.deepEqual(await trees.changedFiles(cwd), ["picked.ts"]);
      assert.match(review.focus.diff, /\+picked/u);
      assert.doesNotMatch(review.focus.diff, /inherited/u);
    });
  }

  nodeIt(
    "attributes a switched branch when a detached checkout returns to the source branch",
    async (t) => {
      const { repo, git, feature } = divergentSwitchFixture(t, "shared");
      git("switch", "-q", "stack-base");
      const cwd = `${repo}-detached`;
      git("worktree", "add", "-q", "--detach", cwd, "source");
      t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
      const trees = new ReviewWorktrees([], new AbortController().signal);
      const initial = await trees.select(cwd);
      assert.equal(initial.snapshot.branch, undefined);
      const command =
        "git switch source && git switch feature && printf 'detached\\n' > detached.ts && git add detached.ts && git commit -qm detached";
      const input = { command };
      await trees.beginMutation(
        { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
        cwd,
      );
      execFileSync("bash", ["-c", command], { cwd });
      await trees.markActiveTouched({
        ...toolReceipt("bash", input),
        toolCallId: "switch",
      });
      const review = await trees.reviewActive(cwd);
      assert.equal(review.snapshot.branch, "feature");
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["detached.ts"]);
      assert.deepEqual(await trees.changedFiles(cwd), ["detached.ts"]);
      assert.match(review.focus.diff, /\+detached/u);
      assert.doesNotMatch(review.focus.diff, /inherited/u);
    },
  );

  nodeIt(
    "attributes a switch and commit followed by a zero-commit reset at the same head",
    async (t) => {
      const { cwd, feature } = divergentSwitchFixture(t, "linked");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      const command =
        "git switch feature && printf 'fixed\\n' > new.ts && git add new.ts && git commit -qm fixed && git reset --hard HEAD";
      const input = { command };
      await trees.beginMutation(
        { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
        cwd,
      );
      execFileSync("bash", ["-c", command], { cwd });
      await trees.markActiveTouched({
        ...toolReceipt("bash", input),
        toolCallId: "switch",
      });
      const review = await trees.reviewActive(cwd);
      assert.equal(review.snapshot.branch, "feature");
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["new.ts"]);
      assert.deepEqual(await trees.changedFiles(cwd), ["new.ts"]);
      assert.match(review.focus.diff, /\+fixed/u);
      assert.doesNotMatch(review.focus.diff, /inherited/u);
    },
  );

  for (const command of [
    "git switch feature && git switch -c fix && printf 'chained\\n' > new.ts && git add new.ts && git commit -qm chained",
    "git switch feature && printf 'chained\\n' > new.ts && git add new.ts && git commit -qm chained && git switch -c fix",
    "git switch --detach origin/feature && printf 'chained\\n' > new.ts && git add new.ts && git commit -qm chained && git switch -c fix",
  ]) {
    nodeIt(`attributes a chained branch switch with commit: ${command}`, async (t) => {
      const { cwd, git, feature } = divergentSwitchFixture(t, "linked");
      git("update-ref", "refs/remotes/origin/feature", feature);
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      const input = { command };
      await trees.beginMutation(
        { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
        cwd,
      );
      execFileSync("bash", ["-c", command], { cwd });
      await trees.markActiveTouched({
        ...toolReceipt("bash", input),
        toolCallId: "switch",
      });
      const review = await trees.reviewActive(cwd);
      assert.equal(review.snapshot.branch, "fix");
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["new.ts"]);
      assert.deepEqual(await trees.changedFiles(cwd), ["new.ts"]);
      assert.match(review.focus.diff, /\+chained/u);
      assert.doesNotMatch(review.focus.diff, /inherited/u);
    });
  }

  nodeIt(
    "attributes a conflict-resolved cherry-pick without inheriting feature commits",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("switch", "-qc", "feature");
      fs.writeFileSync(path.join(repo, "inherited.ts"), "inherited\n");
      git("add", ".");
      git("commit", "-qm", "Inherited");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-qm", "Feature change");
      const feature = git("rev-parse", "HEAD");
      git("checkout", "-q", "-b", "source", "HEAD~2");
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 3;\n");
      git("add", ".");
      git("commit", "-qm", "Source change");
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      const conflict = childProcess.spawnSync(
        "bash",
        ["-c", "git switch feature && git cherry-pick source"],
        { cwd: repo },
      );
      assert.notEqual(conflict.status, 0);
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 4;\n");
      git("add", "src/app.ts");
      execFileSync("git", ["-c", "core.editor=true", "cherry-pick", "--continue"], { cwd: repo });
      assert.match(git("reflog", "-1", "--format=%gs"), /^commit \(cherry-pick\):/u);
      const review = await trees.reviewActive(repo);
      assert.equal(review.snapshot.branch, "feature");
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["src/app.ts"]);
      assert.deepEqual(review.full.files, ["src/app.ts"]);
      assert.deepEqual(await trees.changedFiles(repo), ["src/app.ts"]);
      assert.match(review.focus.diff, /\+export const a = 4;/u);
      assert.doesNotMatch(review.full.diff, /inherited/u);
    },
  );

  nodeIt(
    "anchors a switched branch at the sampled head after concurrent commits and a main-worktree move",
    async (t) => {
      const { repo, cwd, feature } = divergentSwitchFixture(t, "linked");
      const at = (directory: string, ...args: string[]) =>
        execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
      const trees = new ReviewWorktrees([], new AbortController().signal);
      const initial = await trees.select(cwd);
      assert.notEqual(initial.snapshot.gitDir, initial.snapshot.commonGitDir);
      const mainHead = at(repo, "rev-parse", "HEAD");
      execFileSync("bash", ["-c", "git switch feature && git cherry-pick source"], { cwd });
      const sampledHead = at(cwd, "rev-parse", "HEAD");
      let postHead = "";
      const race = onReflogQuery(t, () => {
        fs.writeFileSync(path.join(cwd, "post.txt"), "post-sample\n");
        execFileSync("git", ["add", "."], { cwd });
        execFileSync("git", ["commit", "-qm", "Post-sample commit"], { cwd });
        postHead = at(cwd, "rev-parse", "HEAD");
        fs.writeFileSync(path.join(repo, "main.txt"), "main move\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-qm", "Main move"], { cwd: repo });
      });
      try {
        const review = await trees.reviewActive(cwd);
        assert.equal(race.ran, true);
        assert.equal(review.snapshot.head, sampledHead);
        assert.notEqual(postHead, sampledHead);
        assert.notEqual(at(cwd, "rev-parse", "HEAD"), sampledHead);
        assert.notEqual(at(repo, "rev-parse", "HEAD"), mainHead);
        assert.equal(review.checkout.entry.head, feature);
        assert.deepEqual(review.focus.files, ["picked.ts"]);
      } finally {
        race.restore();
      }
    },
  );

  nodeIt(
    "reviews a cherry-pick when a sibling switches branches at the same commit after sampling",
    async (t) => {
      const { cwd, feature } = divergentSwitchFixture(t, "linked");
      const at = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(cwd);
      execFileSync("bash", ["-c", "git switch feature && git cherry-pick source"], { cwd });
      const sampledHead = at("rev-parse", "HEAD");
      let siblingHead = "";
      const race = onReflogQuery(t, () => {
        execFileSync("git", ["switch", "-qc", "sibling"], { cwd });
        siblingHead = at("rev-parse", "HEAD");
        assert.equal(at("branch", "--show-current"), "sibling");
      });
      try {
        const review = await trees.reviewActive(cwd);
        assert.equal(race.ran, true);
        assert.equal(review.snapshot.head, sampledHead);
        assert.equal(review.snapshot.branch, "feature");
        assert.equal(siblingHead, sampledHead);
        assert.equal(review.checkout.entry.head, feature);
        assert.deepEqual(review.focus.files, ["picked.ts"]);
        assert.match(review.focus.diff, /\+picked/u);
      } finally {
        race.restore();
      }
    },
  );

  nodeIt("reviews a cherry-pick after two post-sample same-commit branch switches", async (t) => {
    const { cwd, feature } = divergentSwitchFixture(t, "linked");
    const at = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(cwd);
    execFileSync("bash", ["-c", "git switch feature && git cherry-pick source"], { cwd });
    const sampledHead = at("rev-parse", "HEAD");
    const race = onReflogQuery(t, () => {
      execFileSync("git", ["switch", "-qc", "sibling"], { cwd });
      execFileSync("git", ["switch", "-qc", "sibling2"], { cwd });
      assert.equal(at("rev-parse", "HEAD"), sampledHead);
      assert.equal(at("branch", "--show-current"), "sibling2");
    });
    try {
      const review = await trees.reviewActive(cwd);
      assert.equal(race.ran, true);
      assert.equal(review.snapshot.head, sampledHead);
      assert.equal(review.snapshot.branch, "feature");
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["picked.ts"]);
      assert.match(review.focus.diff, /\+picked/u);
    } finally {
      race.restore();
    }
  });

  nodeIt("reviews a cherry-pick when a sibling commits and returns after sampling", async (t) => {
    const { cwd, feature } = divergentSwitchFixture(t, "linked");
    const at = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const trees = new ReviewWorktrees([], new AbortController().signal);
    await trees.select(cwd);
    execFileSync("bash", ["-c", "git switch feature && git cherry-pick source"], { cwd });
    const sampledHead = at("rev-parse", "HEAD");
    let siblingHead = "";
    const race = onReflogQuery(t, () => {
      execFileSync("git", ["switch", "-qc", "sibling"], { cwd });
      fs.writeFileSync(path.join(cwd, "sibling.txt"), "sibling\n");
      execFileSync("git", ["add", "."], { cwd });
      execFileSync("git", ["commit", "-qm", "Sibling commit"], { cwd });
      siblingHead = at("rev-parse", "HEAD");
      execFileSync("git", ["switch", "-q", "feature"], { cwd });
      assert.equal(at("rev-parse", "HEAD"), sampledHead);
      assert.equal(at("branch", "--show-current"), "feature");
    });
    try {
      const review = await trees.reviewActive(cwd);
      assert.equal(race.ran, true);
      assert.equal(review.snapshot.head, sampledHead);
      assert.equal(review.snapshot.branch, "feature");
      assert.notEqual(siblingHead, sampledHead);
      assert.equal(review.checkout.entry.head, feature);
      assert.deepEqual(review.focus.files, ["picked.ts"]);
      assert.match(review.focus.diff, /\+picked/u);
      assert.deepEqual(await trees.changedFiles(cwd), ["picked.ts"]);
    } finally {
      race.restore();
    }
  });

  nodeIt("fails closed when a linked worktree has no HEAD reflog", async (t) => {
    const { cwd } = divergentSwitchFixture(t, "linked");
    execFileSync("git", ["config", "core.logAllRefUpdates", "false"], { cwd });
    const log = execFileSync("git", ["rev-parse", "--git-path", "logs/HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim();
    fs.rmSync(path.resolve(cwd, log), { force: true });
    const trees = new ReviewWorktrees([], new AbortController().signal);
    const initial = await trees.select(cwd);
    assert.notEqual(initial.snapshot.gitDir, initial.snapshot.commonGitDir);
    const command = "git switch feature && git cherry-pick source";
    const input = { command };
    await trees.beginMutation(
      { type: "tool_call", toolName: "bash", toolCallId: "switch", input },
      cwd,
    );
    execFileSync("bash", ["-c", command], { cwd });
    await trees.markActiveTouched({
      ...toolReceipt("bash", input),
      toolCallId: "switch",
    });
    const review = await trees.reviewActive(cwd);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    assert.equal(review.checkout.entry.head, head);
    assert.deepEqual(review.focus.files, []);
    assert.equal(shouldSkipFinalPause(review, false, true), true);
    assert.deepEqual(await trees.changedFiles(cwd), undefined);
  });

  nodeIt(
    "a branch cut at HEAD and an amend retain the approved focus and original entry",
    async (t) => {
      const repo = initGitRepo(t);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      const trees = new ReviewWorktrees([], new AbortController().signal);
      await trees.select(repo);
      fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 2;\n");
      git("commit", "-qam", "Reviewed change");
      const approved = await trees.reviewActive(repo);
      assert.deepEqual(approved.focus.files, ["src/app.ts"]);
      await trees.acknowledge(approved);
      git("checkout", "-qb", "feat");
      const cut = await trees.reviewActive(repo);
      assert.deepEqual(cut.focus.files, []);
      assert.deepEqual(cut.full.files, ["src/app.ts"]);
      assert.equal(cut.checkout.acknowledged, true);
      fs.writeFileSync(path.join(repo, "extra.txt"), "amended edit\n");
      git("add", ".");
      git("commit", "-q", "--amend", "--no-edit");
      const amended = await trees.reviewActive(repo);
      assert.deepEqual(amended.focus.files, ["extra.txt"]);
      assert.deepEqual(amended.full.files, ["extra.txt", "src/app.ts"]);
      assert.equal(amended.checkout.acknowledged, true);
    },
  );

  nodeIt(
    "pre-ship and terminal scans refresh a departed background job but ignore later parent commits",
    async (t) => {
      const parent = initGitRepo(t);
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, parent);
      const { context, beforeSettle, changedFiles } = fixture;
      const prompts = captureReviewPrompts(context);
      await sendTool(fixture, job, "change_dir", { path: job });
      await startJob(fixture, job, "job");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      fs.writeFileSync(path.join(parent, "parent.txt"), "parent commit\n");
      execFileSync("git", ["add", "."], { cwd: parent });
      execFileSync("git", ["commit", "-qm", "Parent update"], { cwd: parent });
      fs.writeFileSync(path.join(job, "generated.txt"), "late job output\n");
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /\+late job output/u);
      fs.writeFileSync(path.join(job, "last.txt"), "after review\n");
      assert.deepEqual(await changedFiles(destination), ["generated.txt", "last.txt"]);
    },
  );

  nodeIt(
    "keeps a clean departed background-writer checkout refreshable after settlement",
    async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job);
      const { context, beforeSettle, changedFiles } = fixture;
      const prompts = captureReviewPrompts(context);
      await startJob(fixture, job, "job-late");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      // Settle while the departed checkout is still clean; the job stays pending.
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 0);
      fs.writeFileSync(path.join(job, "after-settle.txt"), "late job write\n");
      assert.deepEqual(await changedFiles(destination), ["after-settle.txt"]);
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /\+late job write/u);
    },
  );

  nodeIt(
    "attributes a shared job's late write when completion arrives after settlement",
    async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job);
      const { base, launch, context, runner, beforeSettle, changedFiles } = fixture;
      const prompts = captureReviewPrompts(context);
      write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
      const sibling = makeLaunch(base, job, { id: "sibling" });
      write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
      await startJob(fixture, job, "job-late");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      // Settle while the shared checkout is still clean and the generator is running.
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 0);
      fs.writeFileSync(path.join(job, "report.txt"), "generated report\n");
      await completeJobs(runner, "job-late");
      assert.deepEqual(await changedFiles(destination), ["report.txt"]);
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /\+generated report/u);
    },
  );

  nodeIt(
    "stops refreshing an isolated completed job's clean checkout after settlement",
    async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job);
      const { context, runner, beforeSettle, changedFiles } = fixture;
      const prompts = captureReviewPrompts(context);
      await startJob(fixture, job, "job-noop", "true");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      await completeJobs(runner, "job-noop");
      fs.writeFileSync(path.join(job, "unrelated.txt"), "other writer\n");
      assert.equal(await changedFiles(destination), undefined);
      await beforeSettle(settleEvent, { ...context, cwd: destination });
      assert.equal(prompts.length, 0);
    },
  );

  for (const receipt of ["status list", "journal result", "codemode entry", "codemode draft"]) {
    nodeIt(`a ${receipt} closes departed jobs before unrelated writes`, async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job);
      const { context, changedFiles, sessionManager } = fixture;
      const ids = ["first", "second"];
      for (const id of ids) {
        await startJob(fixture, job, id, "true");
      }
      await sendTool(fixture, destination, "change_dir", { path: destination });
      const settled = { ...context, cwd: destination };
      const customType = "background-command-receipt";
      if (receipt === "status list") {
        await fixture.toolResult(
          {
            ...toolReceipt("background_command", { action: "status" }),
            details: { jobs: ids.map((id) => ({ id, status: "succeeded" })) },
          },
          settled,
        );
      } else if (receipt === "journal result") {
        for (const id of ids) {
          sessionManager.appendMessage({
            role: "toolResult",
            toolName: "background_command",
            toolCallId: `status-${id}`,
            content: [],
            isError: false,
            details: { id, status: "succeeded" },
            timestamp: Date.now(),
          });
        }
      } else if (receipt === "codemode entry") {
        sessionManager.appendCustomEntry(customType, ids);
      } else {
        await fixture.beforeSettle(
          { ...settleEvent, entries: [{ type: "custom", customType, data: ids }] },
          settled,
        );
      }
      assert.equal(await changedFiles(destination), undefined);
      fs.writeFileSync(path.join(job, "unrelated.txt"), "other writer\n");
      assert.equal(await changedFiles(destination), undefined);
    });
  }

  nodeIt(
    "a stopped run clears a pending departed job with the terminal deadline signal",
    async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job);
      const { changedFiles, sessionManager, stop } = fixture;
      await startJob(fixture, job, "job-noop", "true");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      sessionManager.appendCustomMessageEntry("background-command-complete", "", false, {
        jobIds: ["job-noop"],
      });
      stop.abort();
      assert.equal(await changedFiles(destination), undefined);
      fs.writeFileSync(path.join(job, "unrelated.txt"), "other writer\n");
      assert.equal(await changedFiles(destination), undefined);
    },
  );

  for (const event of ["turn_end", "agent_before_settle"] as const) {
    for (const shared of [false, true]) {
      nodeIt(
        `a ${event} completion entry clears a ${shared ? "shared" : "departed"} job before later writes`,
        async (t) => {
          const job = initGitRepo(t);
          const destination = initGitRepo(t);
          const fixture = await startSentinel(t, job);
          const { base, launch, context, beforeSettle, changedFiles } = fixture;
          const prompts = captureReviewPrompts(context);
          if (shared) {
            write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
            const observer = makeLaunch(base, job, { id: "observer", readOnly: true });
            write(path.join(runDirectory(base, observer.id), "launch.json"), observer);
          }
          await startJob(fixture, job, "job-boundary", "true");
          await sendTool(fixture, destination, "change_dir", { path: destination });
          const entries = [boundaryCompletion("job-boundary")];
          const settled = { ...context, cwd: destination };
          if (event === "turn_end") {
            await fixture.turnEnd({ ...makeTurnEvent("background_command"), entries }, settled);
          } else {
            await beforeSettle({ ...settleEvent, entries }, settled);
          }
          fs.writeFileSync(
            path.join(job, shared ? "sample.out" : "unrelated.txt"),
            "other writer\n",
          );
          assert.equal(await changedFiles(destination), undefined);
          assert.equal(prompts.length, 0);
        },
      );
    }
  }

  nodeIt("a non-waking session completion clears a departed job before changedFiles", async (t) => {
    const job = initGitRepo(t);
    const destination = initGitRepo(t);
    const fixture = await startSentinel(t, job);
    const { changedFiles, sessionManager } = fixture;
    await startJob(fixture, job, "job-branch", "true");
    await sendTool(fixture, destination, "change_dir", { path: destination });
    sessionManager.appendCustomMessageEntry("background-command-complete", "", false, {
      jobIds: ["job-branch"],
    });
    assert.equal(await changedFiles(destination), undefined);
    fs.writeFileSync(path.join(job, "unrelated.txt"), "other writer\n");
    assert.equal(await changedFiles(destination), undefined);
  });

  nodeIt(
    "a non-waking session completion clears a departed job before reviewDeferred",
    async (t) => {
      const job = initGitRepo(t);
      const destination = initGitRepo(t);
      const fixture = await startSentinel(t, job, {
        hasActiveBackgroundWork: () => Promise.resolve(true),
        overseer: { enabled: true, judge: "auto", structuralCheckpoints: false },
      });
      const { context, beforeSettle, sentinel, pi, sessionManager } = fixture;
      const prompts = captureReviewPrompts(context);
      await startJob(fixture, job, "job-deferred", "true");
      await sendTool(fixture, destination, "change_dir", { path: destination });
      const settled = { ...context, cwd: destination };
      await beforeSettle(settleEvent, settled);
      assert.equal(prompts.length, 0);
      sessionManager.appendCustomMessageEntry("background-command-complete", "", false, {
        jobIds: ["job-deferred"],
      });
      assert.equal(await sentinel.reviewDeferred({ ctx: settled, pi }), undefined);
      assert.equal(prompts.length, 0);
      fs.writeFileSync(path.join(job, "unrelated.txt"), "other writer\n");
      assert.equal(await fixture.changedFiles(destination), undefined);
      assert.equal(prompts.length, 0);
    },
  );

  nodeIt(
    "native background_command boundary delivery clears the completed job before changedFiles",
    async (t) => {
      const sdk = await loadSDK(packageRoot());
      const jobs = backgroundCommands(sdk);
      if (jobs === undefined) {
        t.skip("requires Fitch Pi background-command reporting");
        return;
      }
      const repo = initGitRepo(t);
      const destination = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-bg-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const launch = makeLaunch(base, repo, {
        id: "native-bg",
        overseer: { enabled: true, judge: "off", structuralCheckpoints: false },
      });
      const release = path.join(base, "release-job");
      const stop = new AbortController();
      const sentinel = new OverseerSentinel({
        base,
        signal: stop.signal,
        activeLaunch: () => launch,
        activeRunBaseline: () => new Set<string>(),
        hasActiveBackgroundWork: () => Promise.resolve(true),
        isStopping: () => stop.signal.aborted,
        queueCorrections: () => assert.fail("unexpected correction"),
      });
      const sessionManager = NativeSessionManager.create(repo, path.join(base, "sessions"));
      let boundaryNotices = 0;
      const hasBoundary = (event: {
        readonly entries: readonly { readonly type: string; readonly customType?: string }[];
      }): boolean =>
        event.entries.some(
          (entry) =>
            entry.type === "custom_message" && entry.customType === "background-command-complete",
        );
      const countBoundary = (event: {
        readonly entries: readonly { readonly type: string; readonly customType?: string }[];
      }) => {
        if (hasBoundary(event)) {
          boundaryNotices += 1;
        }
      };
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: base,
        sessionManager,
        configure: async (pi) => {
          await jobs(pi);
          sentinel.attach(pi);
          pi.on("turn_end", (event) => {
            countBoundary(event);
            if (hasBoundary(event)) {
              fs.writeFileSync(path.join(repo, "unrelated.txt"), "other writer\n");
            }
          });
          pi.on("agent_before_settle", countBoundary);
        },
      });
      t.after(async () => {
        stop.abort();
        await native.dispose();
      });
      await sentinel.enter(native.pi, native.context);
      const settledContext = { ...native.context, cwd: destination };
      const sessionFile = sessionManager.getSessionFile();
      assert.ok(sessionFile !== undefined);
      const jobRoot = path.resolve(
        path.dirname(sessionFile),
        "background-commands",
        sessionManager.getSessionId(),
      );
      const jobFinished = () => {
        if (!fs.existsSync(jobRoot)) {
          return false;
        }
        return fs.readdirSync(jobRoot).some((id) => {
          try {
            const state: unknown = JSON.parse(
              fs.readFileSync(path.join(jobRoot, id, "control", "state.json"), "utf8"),
            );
            return isRecord(state) && (state.status === "succeeded" || state.status === "failed");
          } catch {
            return false;
          }
        });
      };
      native.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("background_command", {
              action: "start",
              command: `while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.05; done`,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        async () => {
          await sentinel.enter(native.pi, settledContext);
          fs.writeFileSync(release, "");
          await waitFor(jobFinished, "background command job to finish");
          return fauxAssistantMessage("Done.");
        },
        fauxAssistantMessage("Noted."),
      ]);
      await native.session.prompt("Start the background job.");
      assert.ok(boundaryNotices > 0, "expected native boundary completion notice");
      const notices = sessionManager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" && entry.customType === "background-command-complete",
        );
      assert.equal(notices.length, 1);
      await sentinel.enter(native.pi, settledContext);
      fs.writeFileSync(path.join(repo, "unrelated.txt"), "other writer\n");
      assert.equal(await sentinel.changedFiles(native.pi, settledContext), undefined);
    },
  );

  async function startParentJob(t: TestContext, status: "running" | "succeeded") {
    const repo = initGitRepo(t);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-parent-edits-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = makeLaunch(base, repo, { id: "parent" });
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    const native = await createNativeSessionFixture({ cwd: repo, agentDir: base });
    t.after(native.dispose);
    const edits = new ParentEdits(base);
    const call = {
      toolName: "background_command",
      toolCallId: "job-start",
      input: { action: "start", command: "printf 'late job output\\n' > generated.txt" },
    };
    const generate = () => fs.writeFileSync(path.join(repo, "generated.txt"), "late job output\n");
    t.mock.timers.enable({ apis: ["Date"], now: 1000 });
    await edits.begin({ type: "tool_call", ...call }, native.pi, native.context);
    if (status === "succeeded") {
      generate();
    }
    await edits.result(
      {
        ...toolReceipt(call.toolName, call.input),
        toolCallId: call.toolCallId,
        details: { id: "job", status },
      },
      native.context,
    );
    const metadata = () => record(readJson(path.join(base, "review-edits.json")));
    return { edits, context: native.context, generate, metadata };
  }

  nodeIt("a failed completed-job capture keeps the parent edit pending for retry", async (t) => {
    const { edits, context, generate, metadata } = await startParentJob(t, "running");
    generate();
    // A running job announces sharing, not verified ownership of the redirect.
    const observed = () => records(metadata().activity)[0]?.observed;
    assert.equal(observed(), 1000);
    t.mock.timers.tick(10);
    await assert.rejects(
      edits.completed([{ id: "job", succeeded: false }], {
        ...context,
        signal: AbortSignal.abort(),
      }),
    );
    assert.equal(observed(), 1000);
    await edits.completed([{ id: "job", succeeded: false }], context);
    assert.equal(observed(), 1010);
    assert.deepEqual(metadata().edits, []);
  });

  nodeIt("a parent job that succeeds at start publishes once and closes", async (t) => {
    const { edits, context, metadata } = await startParentJob(t, "succeeded");
    assert.deepEqual(
      records(metadata().edits).map((row) => row.file),
      ["generated.txt"],
    );
    await edits.completed([{ id: "job", succeeded: true }], {
      ...context,
      signal: AbortSignal.abort(),
    });
  });

  nodeIt(
    "a job-completion sync skips unchanged leaves and walks deferred entries without reading the branch",
    async (t) => {
      const repo = initGitRepo(t);
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-job-completion-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const native = await createNativeSessionFixture({ cwd: repo, agentDir: base });
      t.after(native.dispose);
      const manager = native.session.sessionManager;
      const received: string[] = [];
      const sync = onJobCompletion(native.pi, async (jobs) => {
        received.push(...jobs.map(({ id }) => id));
      });
      await sync(native.context);
      const leafId = manager.getLeafId();
      const getEntry = t.mock.method(manager, "getEntry");
      const getBranch = t.mock.method(manager, "getBranch");
      assert.equal(manager.getLeafId(), leafId);
      await sync(native.context);
      assert.equal(getEntry.mock.callCount(), 0);
      assert.equal(getBranch.mock.callCount(), 0);
      manager.appendCustomMessageEntry("background-command-complete", "", false, {
        jobIds: ["completed-job"],
      });
      assert.notEqual(manager.getLeafId(), leafId);
      await sync(native.context);
      assert.deepEqual(received, ["completed-job"]);
      assert.equal(getBranch.mock.callCount(), 0);
      assert.equal(getEntry.mock.callCount(), 1);
      assert.deepEqual(
        getEntry.mock.calls.map(({ arguments: args }) => args),
        [[manager.getLeafId(), { images: "defer" }]],
      );
    },
  );
});

nodeIt(
  "enabling Overseer mid-run reviews from launch with the latest owner context and standing rules",
  async (t) => {
    const repo = initGitRepo(t);
    fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 5;\n");
    const { base, context, beforeSettle, launch } = await startSentinel(t, repo, {
      initiallyOff: true,
      ownerContext: "Obsolete intent",
      standingRules: "Obsolete rules",
    });
    const prompts = captureReviewPrompts(context);
    fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 8;\n");
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 0);
    writeLiveOverseerContext(base, {
      ownerContext: "Keep the public return type.",
      standingRules: "Use native primitives.",
    });
    writeLiveOverseer(base, { enabled: true, judge: "auto" });
    assert.equal(await beforeSettle(settleEvent, context), undefined);
    assert.equal(prompts.length, 1);
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /-export const a = 5;\n\+export const a = 8;/u);
    assert.match(prompt, /Keep the public return type\./u);
    assert.match(prompt, /Use native primitives\./u);
    assert.doesNotMatch(prompt, /Obsolete/u);
    assert.equal(readJudgeCheckpoints(base, launch.id)[0]?.outcome, "ok");

    writeLiveOverseerContext(base, {});
    fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 9;\n");
    await beforeSettle(settleEvent, context);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /\+export const a = 9;/u);
    assert.doesNotMatch(
      prompts[1] ?? "",
      /Obsolete|Keep the public return type|Use native primitives/u,
    );
  },
);

nodeIt("only unrequested full local CI emits a single non-blocking tripwire note", async (t) => {
  const repo = initGitRepo(t);
  const run = async (fixture: Awaited<ReturnType<typeof startSentinel>>, command: string) => {
    await fixture.toolResult(
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: command,
        input: { command },
        content: [],
        details: undefined,
        isError: false,
      },
      fixture.context,
    );
    return readOverseerNotes(fixture.base, fixture.launch.id);
  };
  const child = await startSentinel(t, repo);
  const { base, launch, context } = child;
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  for (const command of ["npm run test:unit", "npm ci", "echo 'npm run ci'", "npm run ci:quick"]) {
    assert.deepEqual(await run(child, command), [], command);
  }
  const notes = await run(child, "npm run ci");
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.ok(note);
  assert.equal(note.model, "overseer-tripwire");
  assert.deepEqual(note.findings, []);
  assert.match(note.summary ?? "", /full local CI suite \(npm run ci\).*targeted tests/u);
  assert.deepEqual(await run(child, "  npm  run ci  "), notes);
  const { notices } = notifications(context, base, launch.owner);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.message.customType, "overseer-note");
  const parent = await createNativeSessionFixture({ cwd: repo, agentDir: base });
  t.after(parent.dispose);
  parent.faux.setResponses([fakeAssistant("I'll steer the child toward targeted checks.")]);
  const send = t.mock.method(parent.pi, "sendMessage");
  deliver(parent.pi, parent.context, notices);
  assert.deepEqual(send.mock.calls[0]?.arguments[1], { triggerTurn: true, deliverAs: "steer" });
  await parent.session.waitForIdle();
  assert.equal(parent.faux.state.callCount, 1);
  settleNotices(launch.owner, false);
  assert.equal(fs.existsSync(child.escFile), false);
  const requested = await startSentinel(t, repo, {
    prompt: "Please run npm run ci before reporting.",
  });
  assert.deepEqual(await run(requested, "npm run ci"), []);
  const prohibited = await startSentinel(t, repo, { prompt: "Do not run npm run ci locally" });
  assert.equal((await run(prohibited, "npm run ci")).length, 1);
  for (const prompt of [
    "Skip npm run ci; use GitHub Actions",
    "Avoid npm run ci",
    "skip running full local CI",
    "Please avoid running local CI",
    "Merge without running npm run ci",
    "Do not run npm run ci locally",
  ]) {
    const fixture = await startSentinel(t, repo, { prompt });
    assert.equal((await run(fixture, "npm run ci")).length, 1, prompt);
  }
  for (const prompt of [
    "Please don't forget to run npm run ci",
    "Do not forget to run npm run ci",
    "Never skip npm run ci before reporting",
    "Don't skip full local CI",
  ]) {
    const fixture = await startSentinel(t, repo, { prompt });
    assert.deepEqual(await run(fixture, "npm run ci"), [], prompt);
  }
  const wrapped = await run(
    prohibited,
    "echo 'make ci' && sudo -u test env FOO=1 timeout 30 pnpm run ci",
  );
  assert.equal(wrapped.length, 2);
  assert.match(wrapped[1]?.summary ?? "", /\(pnpm run ci\)/u);
});
