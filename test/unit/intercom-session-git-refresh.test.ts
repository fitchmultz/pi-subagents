import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { resolveSessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeIt(
  "resolveSessionGitContext probes Git twice per repository lookup and skips non-repos",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = testDirectory(t, "ps-git-");
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "wt");
    const unborn = path.join(root, "unborn");
    const plain = path.join(root, "plain");
    fs.mkdirSync(path.join(repo, "nested"), { recursive: true });
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
    execFileSync("git", ["init", "-q", "-b", "main", unborn], { stdio: "ignore" });
    for (const origin of [
      "https://first.example/team/repo.git",
      "https://mirror.example/repo.git",
    ]) {
      execFileSync("git", ["-C", repo, "config", "--add", "remote.origin.url", origin]);
    }
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "init",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "-b", "feat/fast", worktree, "HEAD"],
      {
        stdio: "ignore",
      },
    );

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const checkBranch = async (cwd: string) => {
      const before = countCalls();
      const commonDir = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
      assert.deepEqual(await resolveSessionGitContext(cwd), {
        cwd,
        projectId: hash("sha256", `git:${fs.realpathSync(commonDir)}`, "hex"),
        repoKey: hash("sha256", "first.example/team/repo", "hex"),
        gitRepo: "repo",
        gitBranch: git(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
      });
      assert.equal(countCalls(), before + 2, cwd);
    };
    const fakeBin = path.join(root, "fake-bin");
    const gitCalls = path.join(root, "git-calls.log");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitCalls)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    const countCalls = () =>
      fs.existsSync(gitCalls)
        ? fs.readFileSync(gitCalls, "utf8").trim().split("\n").filter(Boolean).length
        : 0;
    const previousPath = process.env["PATH"];
    process.env["PATH"] = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
    try {
      await checkBranch(path.join(repo, "nested"));
      await checkBranch(worktree);
      const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
      fs.writeFileSync(
        path.join(worktree, ".git"),
        `gitdir: ${path.relative(fs.realpathSync(worktree), gitDir)}\n`,
      );
      const alias = path.join(repo, "linked");
      fs.symlinkSync(worktree, alias, "dir");
      await checkBranch(alias);
      const symlinkRepo = path.join(root, "symlink-repo");
      fs.mkdirSync(symlinkRepo);
      fs.symlinkSync(path.join(repo, ".git"), path.join(symlinkRepo, ".git"), "dir");
      await checkBranch(symlinkRepo);
      git(repo, "pack-refs", "--all");
      await checkBranch(repo);
      await checkBranch(worktree);
      const beforePlain = countCalls();
      assert.deepEqual(await resolveSessionGitContext(plain), {
        cwd: plain,
        projectId: hash("sha256", `cwd:${plain}`, "hex"),
      });
      assert.equal(countCalls(), beforePlain);

      const unbornCtx = await resolveSessionGitContext(unborn);
      assert.equal(unbornCtx.gitRepo, "unborn");
      assert.equal(unbornCtx.gitBranch, "main");

      const bare = path.join(repo, "bare.git");
      git(repo, "clone", "-q", "--bare", repo, bare);
      const beforeBare = countCalls();
      const bareCtx = await resolveSessionGitContext(path.join(bare, "objects"));
      assert.equal(bareCtx.gitRepo, "bare");
      assert.equal(bareCtx.gitBranch, "main");
      assert.ok(countCalls() > beforeBare, "nested bare repository delegates to Git");

      git(repo, "tag", "main");
      await checkBranch(repo);
      git(repo, "pack-refs", "--all");
      await checkBranch(repo);

      git(worktree, "config", "core.abbrev", "12");
      git(worktree, "switch", "--detach", "--quiet");
      const beforeDetached = countCalls();
      const detached = await resolveSessionGitContext(worktree);
      assert.equal(detached.gitBranch, git(worktree, "rev-parse", "--short", "HEAD"));
      assert.ok(countCalls() > beforeDetached, "detached HEAD delegates to Git");
    } finally {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
      }
    }
  },
);

nodeIt(
  "resolveSessionGitContext rejects ambiguous multiline git directory paths without cross-repo projectId collision",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = testDirectory(t, "ps-git-multiline-");
    const alpha = path.join(root, "team\nalpha");
    const beta = path.join(root, "team\nbeta");
    for (const dir of [alpha, beta]) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-C",
          dir,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qm",
          "init",
          "--allow-empty",
        ],
        { stdio: "ignore" },
      );
    }

    const alphaCtx = await resolveSessionGitContext(alpha);
    const betaCtx = await resolveSessionGitContext(beta);
    assert.equal(alphaCtx.gitRepo, undefined);
    assert.equal(alphaCtx.gitBranch, undefined);
    assert.equal(betaCtx.gitRepo, undefined);
    assert.equal(betaCtx.gitBranch, undefined);
    assert.notEqual(
      alphaCtx.projectId,
      betaCtx.projectId,
      "distinct newline-containing repos must not collide on prefix",
    );
  },
);

nodeIt(
  "IntercomSessionEvents refreshes git context on settlement while skipping empty delivery timers",
  async (t) => {
    const cwd = testDirectory(t, "ps-events-settled-");
    let gitRefreshes = 0;
    let schedules = 0;
    const holder: {
      ctx?: Awaited<ReturnType<typeof createNativeSessionFixture>>["context"];
    } = {};
    const native = await createNativeSessionFixture({
      cwd,
      agentDir: getPiAgentDir(),
      configure: (pi) => {
        const lifecycle = {
          agentSettled: () => undefined,
          agentStart: () => undefined,
          clear: () => undefined,
          currentSessionId: "sess-1",
          generation: 1,
          hasNewExplicitContextReset: () => false,
          identity: () => ({ name: "test", cwd }),
          invalidate: () => undefined,
          live: () => holder.ctx ?? null,
          recordTurnOutcome: () => false,
          selectModel: () => undefined,
          setActiveSubagents: () => false,
          start: () => 1,
          status: () => "idle",
          syncTurnError: () => undefined,
          toolEnd: () => undefined,
          toolStart: () => undefined,
          workingOn: undefined,
        };
        const connection = {
          active: null,
          cancelWakes: () => undefined,
          clearTimers: () => undefined,
          refreshGitContext: () => {
            gitRefreshes += 1;
          },
          setWorkingOn: () => undefined,
          shutdown: () => Promise.resolve(),
          start: () => undefined,
          syncIdentity: () => undefined,
          syncModel: () => undefined,
          syncStatus: () => undefined,
        };
        const journal = {
          clearNative: () => undefined,
          consume: () => undefined,
          hasQueued: false,
          prepareReload: () => undefined,
          reconcileConsumed: () => undefined,
          releaseNative: () => undefined,
          reset: () => undefined,
        };
        const delivery = {
          clearTimer: () => undefined,
          drain: () => Promise.resolve(),
          flush: () => undefined,
          pause: () => undefined,
          preparing: () => undefined,
          redeliver: () => Promise.resolve(),
          reset: () => undefined,
          restoring: undefined,
          resume: () => undefined,
          schedule: () => {
            schedules += 1;
          },
          start: () => Promise.resolve(),
        };
        new IntercomSessionEvents(pi, { lifecycle, connection, delivery, journal }).register();
      },
    });
    holder.ctx = native.context;
    t.after(async () => {
      await native.dispose();
    });

    await native.session.extensionRunner.emit({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "read",
      args: {},
    });
    await native.session.extensionRunner.emit({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      result: {},
      isError: false,
    });
    await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    assert.equal(gitRefreshes, 1, "settlement still detects external branch switches");
    assert.equal(schedules, 0, "empty queue must not arm delivery.schedule(0)");
  },
);
