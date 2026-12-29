import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager as NativeSessionManager } from "@earendil-works/pi-coding-agent";
import { backgroundCommands } from "../../src/agent/background-work.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import {
  captureSnapshot,
  diffSnapshots,
  stillClean,
  UNREADABLE_DIFF_MARKER,
} from "../../src/agent/overseer-diff.ts";
import { onJobCompletion } from "../../src/agent/overseer-edit-hooks.ts";
import { ParentEdits } from "../../src/agent/overseer-mutations.ts";
import { OverseerSentinel } from "../../src/agent/overseer-sentinel.ts";
import {
  ReviewWorktrees,
  shouldRunSkeptic,
  shouldSkipFinalPause,
} from "../../src/agent/overseer-worktree.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { readJson, record, records } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  captureReviewPrompts,
  initGitRepo,
  makeLaunch,
  makeTurnEvent,
  sendTool,
  settleEvent,
  startSentinel,
  toolReceipt,
  type SentinelFixture,
} from "../support/overseer-sentinel-helpers.ts";
import { isRecord } from "../../src/shared/unknown.ts";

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
