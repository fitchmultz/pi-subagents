import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test as nodeTest } from "node:test";
import {
  GIT_QUERY_TIMEOUT_MS,
  incompleteGitLookup,
  lookupRepositoryIdentity,
  readNativeGitHeadSnapshot,
  resolveGitHeadContext,
  resolveSessionGitContext,
  resolveSessionProjectId,
  trackedRequestPaths,
} from "../../src/pi-intercom/session-targets.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import { setTestEnv } from "../support/cleanup.ts";
import {
  initGitRepo,
  isolatedGitFixture,
  makeGitTempDir,
  originHash,
  prependGitShim,
  realGitPath,
  runRealGit,
  setGitOrigin,
} from "../support/git-probe-fixtures.ts";

nodeTest("resolveSessionProjectId matches a repository and linked worktree", async (t) => {
  const root = makeGitTempDir(t, "pi-intercom-project-");
  const repo = initGitRepo(path.join(root, "repo"));
  const branchWorktree = path.join(root, "branch-worktree");
  const detachedWorktree = path.join(root, "feature-worktree");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  runRealGit(repo, ["worktree", "add", "-q", "-b", "feat/visibility", branchWorktree, "HEAD"]);
  runRealGit(repo, ["worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"]);
  mkdirSync(path.join(branchWorktree, "src"), { recursive: true });
  mkdirSync(path.join(detachedWorktree, "src"), { recursive: true });
  runRealGit(repo, ["config", "core.abbrev", "12"]);
  const headSha = runRealGit(repo, ["rev-parse", "--short", "HEAD"]);
  const unrelated = path.join(root, "unrelated");
  mkdirSync(unrelated, { recursive: true });

  assert.equal(
    await resolveSessionProjectId(path.join(repo, "src")),
    await resolveSessionProjectId(path.join(detachedWorktree, "src")),
  );
  assert.notEqual(await resolveSessionProjectId(repo), await resolveSessionProjectId(unrelated));

  const mainContext = await resolveSessionGitContext(path.join(repo, "src"));
  const branchContext = await resolveSessionGitContext(path.join(branchWorktree, "src"));
  const detachedContext = await resolveSessionGitContext(path.join(detachedWorktree, "src"));
  assert.deepEqual(await readNativeGitHeadSnapshot(unrelated), {
    headPath: null,
    headContent: null,
  });
  const nonGitContext = await resolveSessionGitContext(unrelated);

  assert.equal(mainContext.cwd, path.join(repo, "src"));
  assert.equal(branchContext.cwd, path.join(branchWorktree, "src"));
  assert.equal(detachedContext.cwd, path.join(detachedWorktree, "src"));
  assert.equal(nonGitContext.cwd, unrelated);
  assert.equal(mainContext.projectId, branchContext.projectId);
  assert.equal(mainContext.projectId, await resolveSessionProjectId(repo));
  assert.equal(mainContext.projectId, detachedContext.projectId);
  assert.equal(mainContext.gitRepo, "repo");
  assert.equal(mainContext.gitBranch, "main");
  assert.equal(branchContext.gitRepo, "repo");
  assert.equal(branchContext.gitBranch, "feat/visibility");
  assert.equal(detachedContext.gitRepo, "repo");
  assert.equal(detachedContext.gitBranch, headSha);
  assert.equal(nonGitContext.gitRepo, undefined);
  assert.equal(nonGitContext.gitBranch, undefined);
});

nodeTest("an unborn bare checkout exposes its symbolic branch and configured origin", async (t) => {
  const { root } = isolatedGitFixture(t);
  const bare = path.join(root, "unborn.git");
  execFileSync(realGitPath(), ["init", "--quiet", "--bare", "--initial-branch=ready", bare]);
  runRealGit(bare, ["config", "remote.origin.url", "https://bare.example/team/repo"]);
  const context = await resolveSessionGitContext(bare);
  assert.equal(context.gitBranch, "ready");
  assert.equal(context.repoKey, originHash("bare.example/team/repo"));
});

nodeTest(
  "readNativeGitHeadSnapshot follows realpath ancestry when cwd enters a repo via a symlink inside another repo",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-symlink-");
    const repoA = initGitRepo(path.join(root, "repo-a"), { branch: "branch-a" });
    const repoB = initGitRepo(path.join(root, "repo-b"), { branch: "branch-b" });
    const repoBSub = path.join(repoB, "sub");
    mkdirSync(repoBSub, { recursive: true });

    const symlinkInA = path.join(repoA, "link-to-b");
    symlinkSync(repoBSub, symlinkInA, "dir");

    const snapshot = await readNativeGitHeadSnapshot(symlinkInA);
    assert.ok(snapshot !== null);
    assert.equal(snapshot.headPath, path.join(realpathSync(repoB), ".git", "HEAD"));
    assert.equal(snapshot.headContent?.trim(), "ref: refs/heads/branch-b");
  },
);

nodeTest(
  "a linked checkout bypasses the HEAD cache when only the resolved gitdir has a different owner",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-owner-");
    const repo = initGitRepo(path.join(root, "repo"));
    const linked = path.join(root, "linked");
    runRealGit(repo, ["worktree", "add", "-q", "-b", "feature", linked]);
    const gitDir = runRealGit(linked, ["rev-parse", "--absolute-git-dir"]);
    assert.equal((await readNativeGitHeadSnapshot(linked))?.headPath, path.join(gitDir, "HEAD"));
    const stat = fs.promises.stat;
    // Exercise a foreign gitdir without requiring chown privileges in CI.
    const owner = t.mock.method(fs.promises, "stat", async (file: fs.PathLike) => {
      const entry = await stat(file);
      if (file === gitDir) {
        entry.uid += 1;
      }
      return entry;
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await readNativeGitHeadSnapshot(linked), null);
    } finally {
      owner.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

for (const probe of ["raw records", "expanded paths"] as const) {
  nodeTest(
    `Git config overflow in ${probe} preserves verified identity without caching`,
    async (t) => {
      const { root, repo } = isolatedGitFixture(t);
      const expandPaths = probe === "expanded paths";
      if (expandPaths) {
        const home = path.join(root, "home".padEnd(128, "x"));
        mkdirSync(home);
        setTestEnv(t, { HOME: home, USERPROFILE: home });
      }
      const previous = await resolveSessionGitContext(repo);
      const initial = originHash("example.com/team/one");
      const updated = originHash("example.com/team/two");
      assert.equal(previous.repoKey, initial);
      setGitOrigin(repo, "https://example.com/team/two.git");
      const dotGit = path.join(repo, ".git");
      const config = path.join(dotGit, "config");
      const clean = readFileSync(config, "utf8");
      const section = expandPaths ? 'includeIf "onbranch:unused"' : 'remote "origin"';
      const line = expandPaths
        ? "  path = ~/unused\n"
        : `  url = https://mirror.example/team/${"replica/".repeat(10)}repo.git\n`;
      writeFileSync(config, `${clean}[include]\n${"  path = repeat-1\n".repeat(10)}`);
      writeFileSync(
        path.join(dotGit, "repeat-1"),
        `[include]\n${"  path = repeat-2\n".repeat(10)}`,
      );
      writeFileSync(path.join(dotGit, "repeat-2"), `[${section}]\n${line.repeat(100)}`);
      // Only the path-expansion query overflows when the raw query returns the new origin.
      assert.equal(await lookupRepositoryIdentity(repo), expandPaths ? updated : undefined);
      const head = await readNativeGitHeadSnapshot(repo);
      const partial = await resolveGitHeadContext(repo, head, undefined, previous);
      assert.equal(partial.context.repoKey, expandPaths ? updated : initial);
      assert.equal(partial.context[incompleteGitLookup], expandPaths ? undefined : true);
      assert.equal(partial.headSnapshot, null);
      assert.equal(
        (await resolveSessionGitContext(repo)).repoKey,
        expandPaths ? updated : undefined,
      );
      writeFileSync(config, clean);
      const recovered = await resolveGitHeadContext(
        repo,
        await readNativeGitHeadSnapshot(repo),
        undefined,
        partial.context,
      );
      assert.equal(recovered.context.repoKey, updated);
      assert.ok(recovered.headSnapshot);
    },
  );
}

nodeTest(
  "checkout identity times out hung Git and retries timed-out config, rev-parse, and tracked paths",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const worktree = path.join(root, "linked");
    runRealGit(repo, ["worktree", "add", "-qb", "linked", worktree]);
    const log = path.join(root, "calls");
    const realGit = realGitPath();
    prependGitShim(
      t,
      root,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(log)}
if [ "$3" = "$STALL_GIT" ]; then
  printf 'https://example.org/partial.git\\n'
  exec /bin/sleep 5
fi
exec ${shellQuote(realGit)} "$@"
`,
    );
    setTestEnv(t, { STALL_GIT: "config" });

    const started = Date.now();
    assert.equal((await resolveSessionGitContext(repo)).repoKey, undefined);
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed >= GIT_QUERY_TIMEOUT_MS / 2,
      `lookup must wait for the Git timeout instead of failing immediately (${elapsed}ms)`,
    );

    delete process.env["STALL_GIT"];
    const good = await resolveSessionGitContext(repo);
    assert.equal(good.repoKey, originHash("example.com/team/one"));
    const linked = await resolveSessionGitContext(worktree);
    assert.equal(linked.projectId, good.projectId);
    assert.equal(linked.repoKey, good.repoKey);
    assert.equal(
      readFileSync(log, "utf8").match(/ config --null --show-origin --get-regexp /gu)?.length,
      3,
    );

    process.env["STALL_GIT"] = "rev-parse";
    assert.deepEqual(await resolveSessionGitContext(repo, undefined, good), {
      ...good,
      gitPending: true,
    });
    assert.equal((await resolveSessionGitContext(repo)).gitPending, true);
    await assert.rejects(
      trackedRequestPaths(repo, ["README.md"]),
      /Failed to locate the Git checkout/u,
    );
    delete process.env["STALL_GIT"];
    assert.deepEqual(await trackedRequestPaths(repo, ["README.md"]), ["README.md"]);
  },
);

nodeTest(
  "transient non-timeout git rev-parse errors preserve same-checkout identity while settled no-repo and checkout switches clear",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const otherRepo = initGitRepo(path.join(root, "other"), {
      origin: "https://example.com/team/other.git",
    });
    const worktree = path.join(root, "linked");
    const nested = path.join(repo, "nested");
    runRealGit(repo, ["worktree", "add", "-qb", "linked", worktree]);
    mkdirSync(nested, { recursive: true });

    const realGit = realGitPath();
    prependGitShim(
      t,
      root,
      `#!/bin/sh
if [ "$3" = "rev-parse" ] && [ -n "$FAIL_REV_PARSE_CODE" ]; then
  if [ -n "$FAIL_REV_PARSE_STDERR" ]; then
    printf '%s\\n' "$FAIL_REV_PARSE_STDERR" >&2
  fi
  exit "$FAIL_REV_PARSE_CODE"
fi
exec ${shellQuote(realGit)} "$@"
`,
    );
    setTestEnv(t, { FAIL_REV_PARSE_CODE: undefined, FAIL_REV_PARSE_STDERR: undefined });

    const good = await resolveSessionGitContext(repo);
    assert.equal(good.repoKey, originHash("example.com/team/one"));
    assert.equal(good.gitBranch, "main");

    // 1. Non-timeout exit 1 after branch switch preserves valid prior same-checkout identity.
    runRealGit(repo, ["switch", "-q", "-c", "feat/transient"]);
    process.env["FAIL_REV_PARSE_CODE"] = "1";
    const transientExit1 = await resolveSessionGitContext(repo, undefined, good);
    assert.deepEqual(transientExit1, { ...good, gitPending: true });

    // 2. Non-timeout exit 128 with non-no-repo stderr also preserves prior identity.
    process.env["FAIL_REV_PARSE_CODE"] = "128";
    process.env["FAIL_REV_PARSE_STDERR"] = "fatal: unable to read HEAD";
    const transientExit128 = await resolveSessionGitContext(repo, undefined, good);
    assert.deepEqual(transientExit128, { ...good, gitPending: true });

    // 3. Recovery after transient failure picks up the new branch and clears gitPending.
    delete process.env["FAIL_REV_PARSE_CODE"];
    delete process.env["FAIL_REV_PARSE_STDERR"];
    const recovered = await resolveSessionGitContext(repo, undefined, transientExit128);
    assert.deepEqual(recovered, { ...good, gitBranch: "feat/transient" });

    // 4. Real cwd switch (to another repo or related worktree) must not carry over stale identity.
    process.env["FAIL_REV_PARSE_CODE"] = "1";
    for (const target of [otherRepo, worktree]) {
      const moved = await resolveSessionGitContext(target, undefined, recovered);
      assert.equal(moved.cwd, target);
      assert.equal(moved.repoKey, undefined);
      assert.equal(moved.gitRepo, undefined);
      assert.equal(moved.gitBranch, undefined);
      assert.equal(moved.gitPending, true);
    }

    // 5. New nested repo under the same cwd must not preserve the outer repo's identity on transient error.
    delete process.env["FAIL_REV_PARSE_CODE"];
    const outerNested = await resolveSessionGitContext(nested);
    assert.equal(outerNested.projectId, good.projectId);
    assert.equal(outerNested.repoKey, good.repoKey);
    execFileSync(realGit, ["init", "-q", "-b", "inner-main", nested], { stdio: "ignore" });
    process.env["FAIL_REV_PARSE_CODE"] = "1";
    const nestedTransient = await resolveSessionGitContext(nested, undefined, outerNested);
    assert.equal(nestedTransient.cwd, nested);
    assert.equal(nestedTransient.repoKey, undefined);
    assert.equal(nestedTransient.gitRepo, undefined);
    assert.notEqual(nestedTransient.projectId, outerNested.projectId);
    assert.equal(nestedTransient.gitPending, true);
    delete process.env["FAIL_REV_PARSE_CODE"];
    const nestedRecovered = await resolveSessionGitContext(nested, undefined, nestedTransient);
    assert.equal(nestedRecovered.gitRepo, "nested");
    assert.equal(nestedRecovered.gitBranch, "inner-main");
    assert.equal(nestedRecovered.repoKey, undefined);

    // 6. Legitimate settled not-a-repo (even when forcing git probe via HEAD file) clears prior identity.
    const plainWithHead = path.join(root, "plain-head");
    mkdirSync(plainWithHead);
    writeFileSync(path.join(plainWithHead, "HEAD"), "not a repo\n");
    const clearedPlain = await resolveSessionGitContext(plainWithHead, undefined, {
      ...recovered,
      cwd: plainWithHead,
    });
    assert.equal(clearedPlain.cwd, plainWithHead);
    assert.equal(clearedPlain.repoKey, undefined);
    assert.equal(clearedPlain.gitRepo, undefined);
    assert.equal(clearedPlain.gitBranch, undefined);
    assert.equal(clearedPlain.gitPending, undefined);

    // 7. Pruned worktree gitdir and removed checkout directory both clear prior identity cleanly.
    const linkedGood = await resolveSessionGitContext(worktree);
    assert.equal(linkedGood.repoKey, good.repoKey);
    rmSync(runRealGit(worktree, ["rev-parse", "--absolute-git-dir"]), {
      recursive: true,
      force: true,
    });
    const prunedWorktree = await resolveSessionGitContext(worktree, undefined, linkedGood);
    assert.equal(prunedWorktree.repoKey, undefined);
    assert.equal(prunedWorktree.gitRepo, undefined);
    assert.equal(prunedWorktree.gitBranch, undefined);
    assert.equal(prunedWorktree.gitPending, undefined);

    const removable = initGitRepo(path.join(root, "removable"), {
      origin: "https://example.com/team/removable.git",
    });
    const removableGood = await resolveSessionGitContext(removable);
    assert.equal(removableGood.repoKey, originHash("example.com/team/removable"));
    rmSync(removable, { recursive: true, force: true });
    const removedDir = await resolveSessionGitContext(removable, undefined, removableGood);
    assert.equal(removedDir.repoKey, undefined);
    assert.equal(removedDir.gitRepo, undefined);
    assert.equal(removedDir.gitBranch, undefined);
    assert.equal(removedDir.gitPending, undefined);
  },
);

for (const layout of ["files", "linked", "bare", "reftable"] as const) {
  nodeTest(
    `direct Git context retries the same ${layout} checkout without carrying identity to its replacement`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { root, repo } = isolatedGitFixture(t);
      const realGit = realGitPath();
      const git = (...args: string[]) => execFileSync(realGit, args, { stdio: "ignore" });
      let cwd = repo;
      if (layout === "linked") {
        const worktree = path.join(root, "linked");
        git("-C", repo, "worktree", "add", "-qb", "linked", worktree);
        cwd = path.join(root, "alias");
        symlinkSync(repo, cwd, "dir");
      } else if (layout === "bare") {
        cwd = path.join(root, "bare");
        git("clone", "-q", "--bare", repo, cwd);
        git("-C", cwd, "remote", "set-url", "origin", "https://example.com/team/one.git");
      } else if (layout === "reftable") {
        cwd = path.join(root, layout);
        try {
          git("init", "-qb", "main", "--ref-format=reftable", cwd);
        } catch {
          t.skip("git on this host does not support --ref-format=reftable");
          return;
        }
        git("-C", cwd, "remote", "add", "origin", "https://example.com/team/one.git");
      }
      const previous = await resolveSessionGitContext(cwd);
      assert.equal(previous.gitBranch, "main");
      assert.equal(previous.repoKey, originHash("example.com/team/one"));

      prependGitShim(
        t,
        root,
        `#!/bin/sh\n[ "$3" != rev-parse ] || exit 1\nexec ${shellQuote(realGit)} "$@"\n`,
      );
      const pending = await resolveSessionGitContext(cwd, undefined, previous);
      assert.deepEqual(pending, { ...previous, gitPending: true });
      if (layout === "linked") {
        rmSync(cwd);
        symlinkSync(path.join(root, "linked"), cwd, "dir");
      } else if (layout === "bare") {
        renameSync(cwd, path.join(root, "old.git"));
        git("init", "-qb", "main", "--bare", cwd);
      } else {
        renameSync(path.join(cwd, ".git"), path.join(root, "old.git"));
        git(
          "init",
          "-qb",
          "main",
          ...(layout === "reftable" ? ["--ref-format=reftable"] : []),
          cwd,
        );
      }
      const replaced = await resolveSessionGitContext(cwd, undefined, pending);
      assert.equal(replaced.gitPending, true);
      assert.notEqual(replaced.projectId, previous.projectId);
      assert.equal(replaced.repoKey, undefined);
      assert.equal(replaced.gitBranch, undefined);
    },
  );
}

for (const layout of ["files", "linked"] as const) {
  for (const probe of ["branch", "origin"] as const) {
    nodeTest(
      `does not preserve a replaced ${layout} checkout when its ${probe} probe fails`,
      { skip: process.platform === "win32" },
      async (t) => {
        const { root, repo } = isolatedGitFixture(t);
        const realGit = realGitPath();
        let cwd = repo;
        let corruptConfig: string;
        let swap: string[];
        if (layout === "linked") {
          const first = path.join(root, "first");
          const second = path.join(root, "second");
          cwd = path.join(root, "active");
          runRealGit(repo, ["config", "extensions.worktreeConfig", "true"]);
          runRealGit(repo, ["worktree", "add", "-qb", "first", first]);
          runRealGit(repo, ["worktree", "add", "-qb", "second", second]);
          const admin = runRealGit(second, ["rev-parse", "--absolute-git-dir"]);
          corruptConfig = path.join(admin, "config.worktree");
          symlinkSync(first, cwd, "dir");
          swap = [
            `/bin/rm ${shellQuote(cwd)}`,
            `/bin/ln -s ${shellQuote(second)} ${shellQuote(cwd)}`,
          ];
        } else {
          const second = initGitRepo(path.join(root, "second"), {
            origin: "https://example.com/team/two.git",
          });
          corruptConfig = path.join(repo, ".git", "config");
          swap = [
            `/bin/mv ${shellQuote(path.join(repo, ".git"))} ${shellQuote(path.join(root, "old.git"))}`,
            `/bin/mv ${shellQuote(path.join(second, ".git"))} ${shellQuote(path.join(repo, ".git"))}`,
          ];
        }
        const previous = await resolveSessionGitContext(cwd);
        assert.equal(previous.repoKey, originHash("example.com/team/one"));
        const arm = path.join(root, "armed");
        const stderr = path.join(root, "stderr");
        const backup = path.join(root, "good.conf");
        writeFileSync(arm, "");
        const command = probe === "branch" ? 'test "$3" = rev-parse' : 'test "$6" = --get-regexp';
        prependGitShim(
          t,
          root,
          `#!/bin/sh
set -e
if ${command} && [ -f ${shellQuote(arm)} ]; then
  /bin/rm ${shellQuote(arm)}
  ${swap.join("\n  ")}
  if [ -f ${shellQuote(corruptConfig)} ]; then
    /bin/mv ${shellQuote(corruptConfig)} ${shellQuote(backup)}
  fi
  printf '[broken\\n' > ${shellQuote(corruptConfig)}
  exec ${shellQuote(realGit)} "$@" 2> ${shellQuote(stderr)}
fi
exec ${shellQuote(realGit)} "$@"
`,
        );
        const head = await readNativeGitHeadSnapshot(cwd);
        const result = await resolveGitHeadContext(cwd, head, undefined, previous);
        assert.match(readFileSync(stderr, "utf8"), /bad config line/u);
        assert.equal(result.context.repoKey, undefined);
        assert.notEqual(result.context.projectId, previous.projectId);
        assert.equal(result.context.gitBranch, undefined);
        assert.equal(result.context[incompleteGitLookup], true);
        assert.equal(result.headSnapshot, null);
        rmSync(corruptConfig);
        if (layout === "files") {
          renameSync(backup, corruptConfig);
        }
        const recovered = await resolveSessionGitContext(cwd, undefined, result.context);
        assert.equal(
          recovered.repoKey,
          originHash(layout === "linked" ? "example.com/team/one" : "example.com/team/two"),
        );
        assert.equal(recovered.gitBranch, layout === "linked" ? "second" : "main");
      },
    );
  }
}
