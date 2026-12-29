import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type Socket } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { fauxAssistantMessage, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { BackgroundWait, reporting } from "../../src/agent/background-work.ts";
import { prepareChildServices } from "../../src/agent/child-runtime.ts";
import { hasStartupWait, loadSDK, packageRoot } from "../../src/agent/host.ts";
import { escalationResolutionSchema, type Escalation } from "../../src/agent/contracts.ts";
import { notifications } from "../../src/agent/notifications.ts";
import {
  captureSnapshot,
  diffSnapshots,
  UNREADABLE_DIFF_MARKER,
} from "../../src/agent/overseer-diff.ts";
import {
  checkpointEvidenceLines,
  checkpointKindLabel,
  inspectJudgeCheckpoints,
  judgeUnavailable,
  readJudgeCheckpoints,
} from "../../src/agent/overseer-evidence.ts";
import {
  queueCorrections as queueCheckpointCorrections,
  resolveActiveEscalation,
} from "../../src/agent/overseer-pause.ts";
import {
  evaluateLiveSkeptic,
  resolveCandidates,
  validateGroundedFindings,
  type SkepticModelRegistry,
} from "../../src/agent/overseer-skeptic.ts";
import {
  OverseerSentinel,
  readFinalNotes,
  readOverseerNotes,
} from "../../src/agent/overseer-sentinel.ts";
import { ReviewWorktrees, shouldSkipFinalPause } from "../../src/agent/overseer-worktree.ts";
import {
  activeOverseer,
  captureOwnerContext,
  OVERSEER_STATE_FILE,
  OverseerController,
  splitModelSpec,
  writeLiveOverseer,
  readLiveOverseerContext,
} from "../../src/agent/overseer.ts";
import { watcherCommand, watcherVerdict } from "../../src/agent/overseer-watcher-evidence.ts";
import { read, runDirectory, write } from "../../src/agent/storage.ts";
import { json, record } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { killIfPresent } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  captureReviewPrompts,
  emptyBoundaryContext,
  fakeAssistant,
  finding,
  initGitRepo,
  makeLaunch,
  makeModel,
  makeStreamRegistry,
  makeTurnEvent,
  settleEvent,
  startSentinel,
  makeErrorTurn,
  toolReceipt,
  waitForEscalation,
} from "../support/overseer-sentinel-helpers.ts";
import { streamMalformedAnthropicVerdict } from "../support/overseer-verdict.ts";
import { readChildProcessStatus } from "../../src/shared/post-exit-stdio-guard.ts";
import { hasErrorCode } from "../../src/shared/unknown.ts";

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
