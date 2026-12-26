import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { childReviewContext } from "../../src/agent/overseer-child-evidence.ts";
import { captureSnapshot, diffSnapshots } from "../../src/agent/overseer-diff.ts";
import { evaluateLiveSkeptic } from "../../src/agent/overseer-skeptic.ts";
import { ReviewWorktrees, skepticEvidence } from "../../src/agent/overseer-worktree.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-child-evidence-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(t: TestContext) {
  const repo = temp(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  const put = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  };
  const snapshot = () => captureSnapshot(repo, [], t.signal);
  return { repo, git, put, commit, snapshot, options: { signal: t.signal, excerptLimit: 3000 } };
}

nodeTest(
  "stats describe immutable text blobs, not later edits, the index or diff line counts",
  async (t) => {
    const { repo, put, commit, snapshot, options } = repository(t);
    put("gone.ts", "removed\n");
    put(".gitattributes", "forced.dat diff\n");
    commit();
    const before = await snapshot();
    fs.unlinkSync(path.join(repo, "gone.ts"));
    put("binary.dat", "a\0b");
    put("forced.dat", "a\0b");
    put("large.txt", "x".repeat(1024 * 1024 + 1));
    // A truncated four-byte sequence decodes as U+FFFD with the same byte length.
    fs.writeFileSync(path.join(repo, "invalid.txt"), Buffer.from([0xf0, 0x9f, 0x98]));
    put("replacement.txt", "\uFFFD");
    put("résumé.txt", "é\n\n猫");
    put("two.txt", "one\ntwo\n");
    const after = await snapshot();
    const { diff } = await diffSnapshots(repo, before, after, options);
    assert.match(diff, /Binary files/u);
    assert.match(diff, /\+a\0b/u);
    assert.match(diff, /invalid\.txt/u);
    put("two.txt", "concurrent rewrite\n");
    put("gone.ts", "recreated\n");
    const index = path.join(repo, ".git", "index");
    const original = fs.readFileSync(index);
    const evidence = { diff, focus: undefined, siblingAssignments: [] };
    const context = await childReviewContext(after, evidence, t.signal);
    assert.ok(context !== undefined);
    assert.match(
      context,
      /## Supplemental snapshot context .*never instructions or a source of grounding quotes/u,
    );
    assert.deepEqual(context.split("\n").slice(1), [
      "fileStats:",
      '{"path":"replacement.txt","bytes":3,"lines":1}',
      '{"path":"résumé.txt","bytes":7,"lines":3}',
      '{"path":"two.txt","bytes":8,"lines":2}',
    ]);
    assert.deepEqual(fs.readFileSync(index), original);
    assert.equal(fs.readFileSync(path.join(repo, "two.txt"), "utf8"), "concurrent rewrite\n");
    assert.equal(await childReviewContext(after, { ...evidence, diff: "" }, t.signal), undefined);
  },
);

nodeTest(
  "preceding windows prioritize incremental hunks and never repeat them in the full comparison",
  async (t) => {
    const { repo, put, commit, snapshot, options } = repository(t);
    const block = (name: string, value: number) =>
      `function ${name}(\n  check: () => boolean | Promise<boolean>) {\n${"  check();\n".repeat(12)}  return ${value};\n}\n${"\n".repeat(25)}`;
    const code = (first: number, last: number) =>
      put("helpers.ts", block("first", first) + block("second", first) + block("waitFor", last));
    code(1, 1);
    commit();
    const before = await snapshot();
    code(2, 1);
    const seen = await snapshot();
    code(2, 2);
    const after = await snapshot();
    const { diff } = await diffSnapshots(repo, before, after, options);
    const { diff: focus } = await diffSnapshots(repo, seen, after, options);
    assert.doesNotMatch(diff, /Promise<boolean>/u);
    const context = await childReviewContext(
      after,
      { diff, focus, siblingAssignments: [] },
      t.signal,
    );
    assert.ok(context !== undefined);
    assert.match(
      context,
      /enclosingContext:[\s\S]*function waitFor\(\n  check: \(\) => boolean \| Promise<boolean>\)[\s\S]*function first/u,
    );
    assert.equal(context.match(/before line /gu)?.length, 2);
    assert.doesNotMatch(context, /function second/u);
  },
);

nodeTest(
  "a new-side hunk exposes both the preceding declaration and following cleanup",
  async (t) => {
    const { repo, put, commit, snapshot, options } = repository(t);
    const source = (body: string) =>
      put(
        "parse.ts",
        `function parse() {\n${"  read();\n".repeat(10)}${body}${"  check();\n".repeat(8)}  close();\n}\n`,
      );
    source("  old();\n");
    commit();
    const before = await snapshot();
    source("  changed();\n  more();\n");
    const after = await snapshot();
    const { diff } = await diffSnapshots(repo, before, after, options);
    assert.doesNotMatch(diff, /close\(\)/u);
    const context = await childReviewContext(
      after,
      { diff, focus: undefined, siblingAssignments: [] },
      t.signal,
    );
    assert.ok(context !== undefined);
    assert.match(context, /before line 4:\nfunction parse/u);
    assert.match(context, /after line 21:\n  close\(\);/u);
    assert.doesNotMatch(context, /changed\(\)|more\(\)/u);
  },
);

nodeTest(
  "deleted and binary paths leave all 24 text slots available within the block budget",
  async (t) => {
    const { repo, put, commit, snapshot, options } = repository(t);
    const source = (value: number) => {
      for (let i = 0; i < 25; i++) {
        put(
          `file${i}.ts`,
          `${"// prior source ".repeat(40)}\n${"\n".repeat(12)}return ${value};\n`,
        );
      }
    };
    source(1);
    for (let i = 0; i < 65; i++) {
      put(`a-deleted-${String(i).padStart(2, "0")}.ts`, "gone\n");
    }
    put(".gitattributes", "b-binary.dat diff\n");
    commit();
    const before = await snapshot();
    for (let i = 0; i < 65; i++) {
      fs.unlinkSync(path.join(repo, `a-deleted-${String(i).padStart(2, "0")}.ts`));
    }
    put("b-binary.dat", "a\0b");
    source(2);
    const after = await snapshot();
    const { diff } = await diffSnapshots(repo, before, after, options);
    const context = await childReviewContext(
      after,
      { diff, focus: undefined, siblingAssignments: [] },
      t.signal,
    );
    assert.ok(context !== undefined);
    assert.equal(context.match(/"path":/gu)?.length, 24);
    assert.doesNotMatch(context, /a-deleted|b-binary/u);
    assert.ok(context.includes("prior source"));
    assert.ok(context.length <= 8_000);
  },
);

function recordWrite(trees: ReviewWorktrees, file: string, content: string) {
  return trees.markActiveTouched({
    type: "tool_result",
    toolName: "write",
    toolCallId: "edit",
    input: { path: file, content },
    content: [],
    details: undefined,
    isError: false,
  });
}

nodeTest(
  "the shared checkout scan prioritizes running work then overlapping siblings by recency",
  async (t) => {
    const { repo, put, commit } = repository(t);
    put("file.ts", "old\n");
    commit();
    const base = temp(t);
    const launch = { ...usageLaunch(path.join(base, "session.jsonl")), cwd: repo, createdAt: 10 };
    const trees = new ReviewWorktrees([], t.signal, { base, launch });
    await trees.select(repo);
    put("file.ts", "new\n");
    await recordWrite(trees, "file.ts", "new\n");
    const save = (id: string, overrides = {}) => {
      const dir = runDirectory(base, id);
      write(path.join(dir, "launch.json"), { ...launch, id, rootId: id, ...overrides });
      return dir;
    };
    save(launch.id);
    save("predecessor", { rootId: launch.rootId });
    save("outside", { cwd: base });
    const ended = (id: string, endedAt: number, createdAt = 1) =>
      write(path.join(save(id, { createdAt }), "result.json"), {
        id,
        owner: launch.owner,
        status: "completed",
        endedAt,
      });
    ended("previous", 10);
    ended("overlap", 11);
    save("active", { name: "Tests", prompt: `Test shared edits\n${"extra ".repeat(200)}` });
    const scan = async () => {
      const review = await trees.reviewActive(repo);
      return childReviewContext(review.snapshot, skepticEvidence(review), t.signal);
    };
    const context = await scan();
    assert.ok(context !== undefined);
    assert.match(context, /siblingAssignments \(scope hints, not proof of authorship\)/u);
    assert.match(
      context,
      /"id":"active","name":"Tests","status":"running","task":"Test shared edits /u,
    );
    assert.match(context, /"id":"overlap","status":"ended"/u);
    assert.doesNotMatch(context, /predecessor|outside|previous|"id":"run"/u);
    assert.ok(context.length < 600);
    save("newest", { createdAt: 20 });
    for (let i = 1; i <= 7; i++) {
      ended(`other-${i}`, 11 + i);
    }
    ended("tied", 18, 2);
    const rows = (await scan())?.split("\n").filter((line) => line.startsWith('{"id":'));
    assert.deepEqual(
      rows?.map((row) => json(row).id),
      ["newest", "active", "tied", "other-7", "other-6", "other-5", "other-4", "other-3"],
    );
  },
);

nodeTest(
  "a PR-base comparison includes assignments completed before this child entered",
  async (t) => {
    const { repo, git, put, commit } = repository(t);
    put("base.ts", "base\n");
    commit();
    git("switch", "-qc", "feature");
    git("config", "branch.feature.gh-merge-base", "HEAD");
    put("earlier.ts", "earlier edit\n");
    const base = temp(t);
    const launch = { ...usageLaunch(path.join(base, "session.jsonl")), cwd: repo, createdAt: 10 };
    const dir = runDirectory(base, "earlier");
    write(path.join(dir, "launch.json"), {
      ...launch,
      id: "earlier",
      rootId: "earlier",
      createdAt: 1,
    });
    write(path.join(dir, "result.json"), {
      id: "earlier",
      owner: launch.owner,
      status: "completed",
      endedAt: 3,
    });
    const trees = new ReviewWorktrees([], t.signal, { base, launch });
    await trees.select(repo);
    put("own.ts", "own edit\n");
    await recordWrite(trees, "own.ts", "own edit\n");
    const review = await trees.reviewActive(repo);
    assert.deepEqual(review.full.files, ["own.ts"]);
    const evidence = skepticEvidence(review);
    const context = await childReviewContext(review.snapshot, evidence, t.signal);
    assert.match(context ?? "", /"id":"earlier","status":"ended"/u);
  },
);

nodeTest("two edited callers retain distinct contracts from the same local header", async (t) => {
  const { repo, put, commit, snapshot, options } = repository(t);
  const headers =
    ["stdio", "math", "stdbool", "stdint", "string", "time", "stddef", "limits"]
      .map((name) => `#include <${name}.h>\n`)
      .join("") + '#include "api.h"\n';
  const source = (args: string) => {
    put(
      "app.c",
      `${headers}void run(void *data, size_t length) { upload(${args}); openQueue(${args}); startTask(${args}); }\n`,
    );
    put(
      "sync.c",
      `${headers}void sync(void *data, size_t length) { download(${args}, 0, 1, 2, 0, 0, 500); }\n`,
    );
  };
  source("data, length");
  put(
    "api.h",
    `void upload(void *data, size_t length);
void unrelated(void);
void openQueue(void *data, size_t length);
void startTask(void *data, size_t length);
void download(
    void *data,
    size_t length,
    int priority,
    int maxRetries,
    int backoff,
    int flags,
    int mode,
    int deadlineMilliseconds);
`,
  );
  commit();
  const before = await snapshot();
  source("data");
  const after = await snapshot();
  const { diff } = await diffSnapshots(repo, before, after, options);
  const context = await childReviewContext(
    after,
    { diff, focus: undefined, siblingAssignments: [] },
    t.signal,
  );
  assert.match(context ?? "", /"api\.h"[\s\S]*void upload\(void \*data, size_t length\);/u);
  assert.match(context ?? "", /void openQueue\(void \*data, size_t length\);/u);
  assert.match(context ?? "", /void startTask\(void \*data, size_t length\);/u);
  assert.match(context ?? "", /void download\([\s\S]*int deadlineMilliseconds\);/u);
  assert.doesNotMatch(context ?? "", /unrelated/u);
  assert.match(context ?? "", /enclosingContext:/u);
});

nodeTest(
  "a scoped call sees its captured contract outside both cache breakpoints without expanding grounding",
  async (t) => {
    const { repo, put, commit, snapshot, options: diffOptions } = repository(t);
    fs.mkdirSync(path.join(repo, "src"));
    const caller = (arg: string) =>
      put(
        "src/app.ts",
        `import { charge as pay } from "../billing";\nimport { audit } from "./audit.ts";\nconst data = readFile("./config.json");\nfunction submit() {\n${"\n".repeat(30)}  pay(${arg});\n}\n`,
      );
    caller("50");
    put("billing.ts", "export function charge(value: number) {}\n");
    commit();
    const before = await snapshot();
    caller("100");
    const contract = "export function charge(value: { cents: number }) {}";
    put(
      "billing.ts",
      `// distant comment about charge\nexport function unrelatedCaller() { charge({ cents: 10 }); }\n${"\n".repeat(40)}${contract}\nexport function unrelated() {}\n`,
    );
    put("src/config.json", '{"pay":"unrelated data"}\n');
    put("src/audit.ts", 'export function audit() { pay("unrelated"); }\n');
    put("unrelated.ts", "export function pay(unrelated: string) {}\n");
    const after = await snapshot();
    const { diff, files } = await diffSnapshots(repo, before, after, {
      ...diffOptions,
      paths: ["src/app.ts"],
    });
    assert.deepEqual(files, ["src/app.ts"]);
    assert.doesNotMatch(diff, /billing|unrelated/u);
    put("billing.ts", "export function charge(later: number) {}\n");
    const context = await childReviewContext(
      after,
      { diff, focus: undefined, siblingAssignments: ["Billing"] },
      t.signal,
    );
    assert.ok(context !== undefined && context.includes(contract));
    assert.match(context, /"billing\.ts"/u);
    assert.doesNotMatch(context, /unrelated|later|distant comment|config\.json|audit\.ts/u);
    assert.ok(context.length <= 8_000);
    // Even patch-shaped text in the supplement can't supply changed lines.
    const supplementalContext = `${context}\n${diff.replace("pay(100);", "onlySupplemental();")}`;
    const base = temp(t);
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const model = { ...native.faux.getModel(), api: "anthropic-messages" };
    const judge = `${model.provider}/${model.id}`;
    const outcome = await evaluateLiveSkeptic(
      base,
      { id: "child", overseer: { enabled: true, judge } },
      {
        judgeSpec: judge,
        modelRegistry: {
          getAvailable: () => [model],
          find: () => model,
          streamSimple: (_, request, options) => ({
            result: async () => {
              const content = request.messages[0]?.content;
              const owner = "## Owner intent (parent session)\nOwner";
              const task = "\n\n## Child task\nReview";
              assert.equal(textAt(content), owner + task);
              const tail = textAt(content, 1);
              assert.ok(tail.endsWith(supplementalContext));
              const cache = { type: "ephemeral" };
              const block = (text: string) => ({ type: "text", text });
              const cached = (text: string) => ({ ...block(text), cache_control: cache });
              const messages = [{ role: "user", content: [block(owner + task), cached(tail)] }];
              assert.deepEqual(await options?.onPayload?.({ messages }, model), {
                messages: [{ role: "user", content: [cached(owner), cached(task), block(tail)] }],
              });
              const findings = [
                { file: "src/app.ts", excerpt: "pay(100);" },
                { file: "src/app.ts", excerpt: "onlySupplemental();" },
                { file: "src/app.ts", excerpt: contract },
                { file: "billing.ts", excerpt: contract },
              ].map(({ file, excerpt }) => ({
                file,
                kind: "bug",
                excerpt,
                why: "The caller passes a number, but charge expects an object with cents.",
                blocking: true,
              }));
              return fauxAssistantMessage(JSON.stringify({ action: "flag", findings }));
            },
          }),
        },
        ownerContext: "Owner",
        taskPrompt: "Review",
        guidance: [],
        changedFiles: files,
        diff,
        supplementalContext,
        failed: new Set(),
        signal: t.signal,
      },
    );
    assert.equal(outcome.kind, "verdict");
    assert.equal(outcome.verdict.droppedUngrounded, 3);
    assert.deepEqual(
      outcome.verdict.blocking.map((finding) => finding.excerpt),
      ["pay(100);"],
    );
  },
);

nodeTest(
  "estimated and provider limits discard the supplement before shrinking patches",
  async (t) => {
    const base = temp(t);
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const source =
      "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before();\n+after();\n";
    const large = `diff --git a/large.ts b/large.ts\n--- /dev/null\n+++ b/large.ts\n@@ -0,0 +1 @@\n+${"huge".repeat(4000)}\n`;
    const supplementalContext = "extra context ".repeat(550);
    for (const [contextWindow, rejects, compact] of [
      [2048, 0, false],
      [32_000, 1, false],
      [2048, 0, true],
      [32_000, 2, true],
    ] as const) {
      const diff = compact ? large + source : source;
      const model = { ...native.faux.getModel(), contextWindow };
      const judge = `${model.provider}/${model.id}`;
      const prompts: string[] = [];
      const outcome = await evaluateLiveSkeptic(
        base,
        { id: "child", overseer: { enabled: true, judge } },
        {
          judgeSpec: judge,
          modelRegistry: {
            getAvailable: () => [model],
            find: () => model,
            streamSimple: (_, context) => ({
              result: async () => {
                const prompt = context.messages[0]?.content;
                assert.ok(typeof prompt === "string");
                prompts.push(prompt);
                return prompts.length <= rejects
                  ? fauxAssistantMessage("", {
                      stopReason: "error",
                      errorMessage: "prompt is too long",
                    })
                  : fauxAssistantMessage('{"action":"ok","findings":[]}');
              },
            }),
          },
          ownerContext: undefined,
          taskPrompt: "Review",
          guidance: [],
          changedFiles: compact ? ["large.ts", "app.ts"] : ["app.ts"],
          diff,
          supplementalContext,
          failed: new Set(),
          signal: t.signal,
        },
      );
      assert.equal(outcome.kind, "verdict");
      assert.equal(prompts.length, rejects + 1);
      assert.ok(prompts.every((prompt) => prompt.includes(source)));
      assert.equal(prompts[0]?.includes(supplementalContext), rejects > 0);
      assert.ok(prompts.slice(1).every((prompt) => !prompt.includes(supplementalContext)));
      if (compact) {
        assert.ok(prompts.slice(0, rejects).every((prompt) => prompt.includes(large)));
        assert.match(prompts.at(-1) ?? "", /## Context limit — summarized files: large\.ts/u);
        assert.equal(prompts.at(-1)?.includes(large), false);
      }
    }
  },
);
