import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import timers from "node:timers/promises";
import { createEditTool } from "@earendil-works/pi-coding-agent";
import { resolveActiveEscalation } from "../../src/agent/overseer-pause.ts";
import { ReviewWorktrees, skepticEvidence } from "../../src/agent/overseer-worktree.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  captureReviewPrompts,
  finding,
  initGitRepo,
  makeLaunch,
  makeTurnEvent,
  settleEvent,
  startSentinel,
  opaqueRead,
  opaqueWrite,
  parentCheckout,
  sharedCheckout,
  toolReceipt,
  waitForEscalation,
} from "../support/overseer-sentinel-helpers.ts";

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
