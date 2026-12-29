import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  escalationResolutionSchema,
  escalationSchema,
  type Escalation,
} from "../../src/agent/contracts.ts";
import { deliver, notifications, settle as settleNotices } from "../../src/agent/notifications.ts";
import { captureSnapshot, diffSnapshots } from "../../src/agent/overseer-diff.ts";
import {
  CheckoutWrites,
  EditPublisher,
  siblingEdits,
  type MutationStart,
  unverifiedMutation,
} from "../../src/agent/overseer-mutations.ts";
import { readJudgeCheckpoints } from "../../src/agent/overseer-evidence.ts";
import {
  EscalationPause,
  readEscalation,
  resolveActiveEscalation,
  type SteerCommand,
} from "../../src/agent/overseer-pause.ts";
import { evaluateLiveSkeptic, ReviewerMemory } from "../../src/agent/overseer-skeptic.ts";
import { readFinalNotes, readOverseerNotes } from "../../src/agent/overseer-sentinel.ts";
import {
  ReviewWorktrees,
  shouldRunSkeptic,
  shouldSkipFinalPause,
  skepticEvidence,
} from "../../src/agent/overseer-worktree.ts";
import { writeLiveOverseer, writeLiveOverseerContext } from "../../src/agent/overseer.ts";
import { enqueue, read, runDirectory, write } from "../../src/agent/storage.ts";
import { readJson, record, records } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  captureReviewPrompts,
  fakeAssistant,
  finding,
  initGitRepo,
  makeLaunch,
  makeModel,
  makeStreamRegistry,
  makeTurnEvent,
  sendTool,
  settleEvent,
  startSentinel,
  makeErrorTurn,
  opaqueWrite,
  parentCheckout,
  sharedCheckout,
  toolReceipt,
  waitForEscalation,
} from "../support/overseer-sentinel-helpers.ts";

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
