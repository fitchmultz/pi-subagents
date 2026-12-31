import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { ProjectGitRefresh, projectPresence } from "../../src/pi-intercom/project-presence.ts";
import type { SessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import {
  initGitRepo,
  installGitCounter,
  makeGitTempDir,
  originHash,
  prependGitShim,
  realGitPath,
  runRealGit,
} from "../support/git-probe-fixtures.ts";

function createGitRefreshHarness(t: TestContext, initialCwd: string) {
  let cwd = initialCwd;
  let current: SessionGitContext | undefined;
  const refresher = new ProjectGitRefresh({
    cwd: () => cwd,
    context: () => current,
    publish: (context) => {
      current = context;
    },
  });
  deferCleanup(t, () => refresher.reset());
  return {
    sync: () => refresher.refresh(false, false),
    forceRefresh: () => refresher.refresh(true, false),
    setCwd: (next: string) => {
      cwd = next;
    },
    context: () => current,
  };
}

nodeTest(
  "resyncs a main worktree origin edited through config --worktree",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-main-config-");
    const repo = initGitRepo(path.join(root, "repo"));
    runRealGit(repo, ["config", "extensions.worktreeConfig", "true"]);
    runRealGit(repo, [
      "config",
      "--worktree",
      "remote.origin.url",
      "https://github.com/demo/first.git",
    ]);
    const calls = installGitCounter(t, root);
    const git = createGitRefreshHarness(t, repo);
    await git.sync();
    const initialKey = git.context()?.repoKey;
    assert.equal(initialKey, originHash("github.com/demo/first"));
    const initial = calls();

    runRealGit(repo, [
      "config",
      "--worktree",
      "remote.origin.url",
      "https://github.com/demo/second.git",
    ]);
    await git.sync();
    assert.equal(git.context()?.repoKey, originHash("github.com/demo/second"));
    assert.equal(calls(), initial + 2, "known config roots need no new discovery probe");
    await git.sync();
    assert.equal(
      calls(),
      initial + 2,
      "no Git subprocesses when the checkout and config are unchanged",
    );
  },
);

for (const [scope, startsAbsent, addsInclude] of [
  ["home", true, true],
  ["xdg", false, false],
  ["global override", true, false],
  ["system override", false, true],
  ["Git-reported system", true, true],
] as const) {
  nodeTest(
    `refreshes a warm origin after an initially ${startsAbsent ? "absent" : "irrelevant"} ${scope} config changes`,
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeGitTempDir(t, "git-config-root-");
      const home = path.join(root, "home");
      const xdg = path.join(root, "xdg");
      const realGit = realGitPath();
      const system = path.join(root, "system.gitconfig");
      const global = path.join(root, "global.gitconfig");
      const files = {
        home: path.join(home, ".gitconfig"),
        xdg: path.join(xdg, "git", "config"),
        "global override": global,
        "system override": system,
        "Git-reported system": system,
      };
      const config = files[scope];
      const envOverrides: Record<string, string | undefined> = {
        HOME: home,
        XDG_CONFIG_HOME: xdg,
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_SYSTEM: undefined,
        GIT_CONFIG_NOSYSTEM: "1",
      };
      if (scope === "global override") {
        envOverrides["GIT_CONFIG_GLOBAL"] = global;
      } else if (scope === "system override" || scope === "Git-reported system") {
        envOverrides["GIT_CONFIG_NOSYSTEM"] = undefined;
        envOverrides["GIT_CONFIG_SYSTEM"] = system;
      }
      const oracleEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) {
          delete oracleEnv[key];
        } else {
          oracleEnv[key] = value;
        }
      }
      if (scope === "Git-reported system") {
        // Exercise a system root unknown to Node without modifying Git's installed config.
        envOverrides["GIT_CONFIG_SYSTEM"] = undefined;
      }
      setTestEnv(t, envOverrides);
      if (scope === "Git-reported system") {
        prependGitShim(
          t,
          root,
          `#!/bin/sh\nexport GIT_CONFIG_SYSTEM=${shellQuote(system)}\nexec ${shellQuote(realGit)} "$@"\n`,
          "git-system-root",
        );
      }

      mkdirSync(home);
      mkdirSync(path.dirname(files.xdg), { recursive: true });
      if (!startsAbsent) {
        writeFileSync(config, "[core]\n  quotePath = true\n");
      }

      const repo = initGitRepo(path.join(root, "repo"));
      const cwd = path.join(repo, "nested");
      mkdirSync(cwd);
      const raw = addsInclude ? "https://original.example/team/repo.git" : "project/repo.git";
      runRealGit(cwd, ["config", "remote.origin.url", raw], oracleEnv);
      const calls = installGitCounter(t, root);
      const git = createGitRefreshHarness(t, cwd);
      await git.sync();
      const initialKey = git.context()?.repoKey;
      assert.equal(initialKey, addsInclude ? originHash("original.example/team/repo") : undefined);
      const initial = calls();
      await git.sync();
      assert.equal(calls(), initial, "unchanged checkout does not spawn Git");

      const url = "https://updated.example/team/repo.git";
      if (addsInclude) {
        writeFileSync(
          path.join(path.dirname(config), "origin.inc"),
          `[remote "origin"]\n  url = ${url}\n`,
        );
        writeFileSync(config, "[include]\n  path = origin.inc\n");
      } else {
        writeFileSync(config, '[url "https://updated.example/team/"]\n  insteadOf = project/\n');
      }
      assert.equal(runRealGit(cwd, ["ls-remote", "--get-url", "--", "origin"], oracleEnv), url);
      await git.sync();
      assert.equal(git.context()?.repoKey, originHash("updated.example/team/repo"));
      const updated = calls();
      assert.ok(updated > initial, "a non-forced sync re-reads changed Git config");
      await git.sync();
      assert.equal(calls(), updated, "unchanged roots stay warm after the edit");
      rmSync(config);
      await git.sync();
      assert.equal(git.context()?.repoKey, initialKey);
    },
  );
}

nodeTest(
  "refreshes relative Git config and includes from the actual Git setup directory",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-relative-");
    const repo = initGitRepo(path.join(root, "repo"));
    const cwd = path.join(repo, "sub");
    const tree = path.join(root, "tree");
    mkdirSync(cwd);
    mkdirSync(tree);
    runRealGit(repo, ["config", "core.worktree", tree]);
    runRealGit(repo, ["config", "remote.origin.url", "project/repo.git"]);
    const cfg = path.join(cwd, "cfg");
    const include = path.join(cwd, "include.conf");
    const rewrite = (host: string) => `[url "https://${host}/team/"]\n  insteadOf = project/\n`;
    writeFileSync(path.join(repo, "cfg"), rewrite("decoy.example"));
    writeFileSync(cfg, "[include]\n  path = include.conf\n");
    writeFileSync(include, rewrite("first.example"));
    setTestEnv(t, { GIT_CONFIG_GLOBAL: "cfg", GIT_CONFIG_NOSYSTEM: "1" });
    const oracleEnv = { ...process.env };
    const calls = installGitCounter(t, root);
    const git = createGitRefreshHarness(t, cwd);
    await git.sync();
    assert.equal(git.context()?.repoKey, originHash("first.example/team/repo"));

    for (const [file, host] of [
      [include, "second.example"],
      [cfg, "third.example"],
    ] as const) {
      writeFileSync(file, rewrite(host));
      assert.equal(
        runRealGit(cwd, ["ls-remote", "--get-url", "--", "origin"], oracleEnv),
        `https://${host}/team/repo.git`,
      );
      await git.sync();
      assert.equal(git.context()?.repoKey, originHash(`${host}/team/repo`));
      const settled = calls();
      await git.sync();
      assert.equal(calls(), settled);
    }
  },
);

nodeTest(
  "does not cache an origin read during a branch switch away and back",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-branch-race-");
    const repo = initGitRepo(path.join(root, "repo"), { branch: "start" });
    const realGit = realGitPath();
    runRealGit(repo, ["branch", "next"]);
    for (const branch of ["start", "next"]) {
      const include = `${branch}.conf`;
      writeFileSync(
        path.join(repo, ".git", include),
        `[remote "origin"]\n  url = https://example.com/${branch}/repo.git\n`,
      );
      runRealGit(repo, ["config", `includeIf.onbranch:${branch}.path`, include]);
    }
    const arm = path.join(root, "armed");
    const capture = path.join(root, "capture");
    prependGitShim(
      t,
      root,
      `#!/bin/sh
set -e
if [ "$3" = config ] && [ "$6" = --get-regexp ] && [ -f ${shellQuote(arm)} ]; then
  /bin/rm ${shellQuote(arm)}
  ${shellQuote(realGit)} -C "$2" switch -q next
  ${shellQuote(realGit)} "$@" > ${shellQuote(capture)}
  ${shellQuote(realGit)} -C "$2" switch -q start
  exec /bin/cat ${shellQuote(capture)}
fi
exec ${shellQuote(realGit)} "$@"
`,
      "git-branch-race",
    );
    const calls = installGitCounter(t, root);
    const git = createGitRefreshHarness(t, repo);
    await git.sync();
    const startKey = originHash("example.com/start/repo");
    assert.equal(git.context()?.repoKey, startKey);

    writeFileSync(arm, "");
    await git.forceRefresh();
    assert.match(readFileSync(capture, "utf8"), /https:\/\/example\.com\/next\/repo\.git/u);
    assert.notEqual(git.context()?.repoKey, originHash("example.com/next/repo"));
    await git.sync();
    assert.equal(git.context()?.repoKey, startKey);
    const settled = calls();
    await git.sync();
    assert.equal(calls(), settled);
  },
);

for (const setting of ["include.path", "includeIf.onbranch:main.path"] as const) {
  nodeTest(
    `republishes an origin edited through ${setting} without another prompt`,
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeGitTempDir(t, "git-include-");
      const home = path.join(root, "home");
      mkdirSync(home);
      setTestEnv(t, { HOME: home });
      const repo = initGitRepo(path.join(root, "repo"));
      const cwd = path.join(repo, "subdir");
      mkdirSync(cwd);
      const relative = setting === "include.path";
      runRealGit(repo, ["config", setting, relative ? "origin.conf" : "~/origin.conf"]);
      const include = path.join(relative ? path.join(repo, ".git") : home, "origin.conf");
      writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/demo/first.git\n');
      const calls = installGitCounter(t, root);
      const git = createGitRefreshHarness(t, cwd);
      await git.sync();
      const firstKey = originHash("github.com/demo/first");
      const firstProjectId = git.context()?.projectId;
      assert.equal(git.context()?.repoKey, firstKey);
      const initial = calls();
      await git.sync();
      assert.equal(calls(), initial, "unchanged includes do not spawn Git on routine sync");

      writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/demo/second.git\n');
      await git.sync();
      assert.equal(git.context()?.repoKey, originHash("github.com/demo/second"));
      assert.equal(git.context()?.projectId, firstProjectId);
      rmSync(include);
      await git.sync();
      assert.equal(git.context()?.repoKey, undefined);
      writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/demo/first.git\n');
      await git.sync();
      assert.equal(git.context()?.repoKey, firstKey);
    },
  );
}

for (const phase of ["initial", "forced refresh"] as const) {
  for (const mode of ["included origin", "included rewrite"] as const) {
    nodeTest(
      `does not cache a stale ${mode} changed during ${phase}`,
      { skip: process.platform === "win32" },
      async (t) => {
        const root = makeGitTempDir(t, "git-include-race-");
        const repo = initGitRepo(path.join(root, "repo"));
        runRealGit(repo, ["config", "include.path", "origin.conf"]);
        const include = path.join(repo, ".git", "origin.conf");
        const replacement = path.join(root, "replacement.conf");
        const config = (owner: string) =>
          mode === "included origin"
            ? `[remote "origin"]\n\turl = https://github.com/${owner}/repo.git\n`
            : `[url "https://github.com/${owner}/"]\n\tinsteadOf = project/\n`;
        if (mode === "included rewrite") {
          runRealGit(repo, ["config", "remote.origin.url", "project/repo.git"]);
        }
        writeFileSync(include, config("old"));
        const log = path.join(root, "git-calls");
        const realGit = realGitPath();
        // The real origin query already exited. Replace the file before letting
        // the next real Git invocation expand the include paths.
        prependGitShim(
          t,
          root,
          `#!/bin/sh
set -e
printf . >> ${shellQuote(log)}
if [ "$6" = "--type=path" ] && [ -f ${shellQuote(replacement)} ]; then
  /bin/mv ${shellQuote(replacement)} ${shellQuote(include)}
fi
exec ${shellQuote(realGit)} "$@"
`,
          "git-include-race",
        );
        if (phase === "initial") {
          writeFileSync(replacement, config("new"));
        }
        const git = createGitRefreshHarness(t, repo);
        await git.sync();
        if (phase === "forced refresh") {
          assert.equal(git.context()?.repoKey, originHash("github.com/old/repo"));
          writeFileSync(replacement, config("new"));
          await git.forceRefresh();
        }
        assert.equal(existsSync(replacement), false, "Git reached the gated include query");
        await git.sync();
        assert.equal(git.context()?.repoKey, originHash("github.com/new/repo"));
        const settled = statSync(log).size;
        await git.sync();
        assert.equal(statSync(log).size, settled, "the next unchanged sync skips Git");
      },
    );
  }
}

nodeTest(
  "retries a failed initial or branch probe without losing prior same-checkout identity",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-retry-");
    const repo = initGitRepo(path.join(root, "alpha"), {
      origin: "https://github.com/demo/alpha.git",
    });
    const failOnce = path.join(root, "fail-next");
    const calls = installGitCounter(t, root, failOnce);
    const git = createGitRefreshHarness(t, repo);

    writeFileSync(failOnce, "");
    await git.sync();
    const initialProjectId = git.context()?.projectId;
    assert.equal(git.context()?.gitBranch, undefined);
    assert.equal(calls(), 1);

    await git.sync();
    const firstRecovery = calls();
    assert.ok(firstRecovery >= 3);
    assert.equal(git.context()?.gitBranch, "main");
    const projectId = git.context()?.projectId;
    const repoKey = git.context()?.repoKey;
    assert.notEqual(projectId, initialProjectId);
    assert.equal(repoKey, originHash("github.com/demo/alpha"));

    runRealGit(repo, ["switch", "-q", "-c", "feature"]);
    writeFileSync(failOnce, "");
    await git.sync();
    assert.equal(calls(), firstRecovery + 1);
    assert.equal(git.context()?.projectId, projectId);
    assert.equal(git.context()?.repoKey, repoKey);
    assert.equal(git.context()?.gitRepo, "alpha");
    assert.equal(git.context()?.gitBranch, "main");
    assert.equal(git.context()?.gitPending, true);
    const transientPresence = projectPresence(repo, git.context());
    assert.equal(transientPresence.projectId, projectId);
    assert.equal(transientPresence.repoKey, repoKey);

    await git.sync();
    // Both retries rediscover roots because the failed checkout probe could not cache them.
    const after = firstRecovery * 2;
    assert.equal(calls(), after);
    assert.equal(git.context()?.gitBranch, "feature");
    assert.equal(git.context()?.projectId, projectId);
    assert.equal(git.context()?.repoKey, repoKey);
    assert.equal(git.context()?.gitPending, undefined);
    await git.sync();
    assert.equal(calls(), after);
  },
);

nodeTest(
  "detects symlinked worktree moves and shared config origin edits without stale identity",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-wt-link-");
    const repo = initGitRepo(path.join(root, "alpha"), {
      origin: "https://github.com/demo/alpha.git",
    });
    const worktree = path.join(root, "linked");
    const link = path.join(root, "active-link");
    runRealGit(repo, ["worktree", "add", "-q", "-b", "wt-branch", worktree]);
    symlinkSync(repo, link, "dir");

    const failOnce = path.join(root, "fail-next");
    installGitCounter(t, root, failOnce);
    const git = createGitRefreshHarness(t, link);

    await git.sync();
    assert.equal(git.context()?.gitBranch, "main");
    const alphaKey = git.context()?.repoKey;
    assert.equal(alphaKey, originHash("github.com/demo/alpha"));

    unlinkSync(link);
    symlinkSync(worktree, link, "dir");
    writeFileSync(failOnce, "");
    await git.sync();
    assert.equal(git.context()?.gitBranch, undefined);
    assert.equal(git.context()?.repoKey, undefined);
    assert.equal(git.context()?.gitPending, true);

    await git.sync();
    assert.equal(git.context()?.gitBranch, "wt-branch");
    assert.equal(git.context()?.repoKey, alphaKey);

    runRealGit(repo, ["remote", "set-url", "origin", "https://github.com/demo/beta.git"]);
    await git.sync();
    const betaKey = git.context()?.repoKey;
    assert.equal(betaKey, originHash("github.com/demo/beta"));
    assert.notEqual(betaKey, alphaKey);
  },
);

nodeTest(
  "remembers the newly discovered checkout when its origin probe fails",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-origin-retry-");
    const first = initGitRepo(path.join(root, "first"), { origin: "https://github.com/demo/a" });
    const second = initGitRepo(path.join(root, "second"), {
      branch: "other",
      origin: "https://github.com/demo/b",
    });
    const link = path.join(root, "cwd");
    symlinkSync(first, link, "dir");
    const fail = path.join(root, "fail");
    installGitCounter(t, root, fail);
    const git = createGitRefreshHarness(t, link);
    await git.sync();
    const firstProjectId = git.context()?.projectId;
    const firstRepoKey = git.context()?.repoKey;
    assert.equal(firstRepoKey, originHash("github.com/demo/a"));

    unlinkSync(link);
    symlinkSync(second, link, "dir");
    writeFileSync(fail, "config");
    await git.sync();
    assert.equal(existsSync(fail), false, "origin probe reached Git");
    const secondProjectId = git.context()?.projectId;
    assert.notEqual(secondProjectId, firstProjectId);
    assert.equal(git.context()?.gitBranch, "other");
    assert.equal(git.context()?.repoKey, undefined);

    writeFileSync(fail, "rev-parse");
    await git.sync();
    assert.equal(existsSync(fail), false, "checkout retry reached Git");
    assert.equal(git.context()?.projectId, secondProjectId);
    assert.equal(git.context()?.gitBranch, "other");
    assert.equal(git.context()?.repoKey, undefined);

    await git.sync();
    assert.equal(git.context()?.projectId, secondProjectId);
    assert.equal(git.context()?.repoKey, originHash("github.com/demo/b"));
  },
);

nodeTest(
  "clears stale identity on replaced repo and removed checkout during routine sync",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-checkout-clear-");
    const realGit = realGitPath();
    const failOnce = path.join(root, "fail-next");
    installGitCounter(t, root, failOnce);

    // 1. Replaced repo at the exact same path and branch clears old origin even on transient error.
    const replaced = initGitRepo(path.join(root, "replaced"), {
      origin: "https://github.com/demo/replaced.git",
    });
    const replacedGit = createGitRefreshHarness(t, replaced);
    await replacedGit.sync();
    assert.equal(replacedGit.context()?.repoKey, originHash("github.com/demo/replaced"));
    rmSync(path.join(replaced, ".git"), { recursive: true, force: true });
    execFileSync(realGit, ["init", "-q", "-b", "main", replaced], { stdio: "ignore" });
    writeFileSync(failOnce, "");
    await replacedGit.sync();
    assert.equal(replacedGit.context()?.repoKey, undefined);
    assert.equal(replacedGit.context()?.gitPending, true);
    await replacedGit.sync();
    assert.equal(replacedGit.context()?.gitBranch, "main");
    assert.equal(replacedGit.context()?.repoKey, undefined);
    assert.equal(replacedGit.context()?.gitPending, undefined);

    // 2. Ordinary removed .git clears repo identity immediately on routine sync.
    rmSync(path.join(replaced, ".git"), { recursive: true, force: true });
    await replacedGit.sync();
    assert.equal(replacedGit.context()?.gitRepo, undefined);
    assert.equal(replacedGit.context()?.gitBranch, undefined);
    assert.equal(replacedGit.context()?.repoKey, undefined);
    assert.equal(replacedGit.context()?.gitPending, undefined);

    // 3. Deleting the checkout directory itself also clears repo identity on routine sync.
    const removable = initGitRepo(path.join(root, "removable"), {
      origin: "https://github.com/demo/removable.git",
    });
    const removableGit = createGitRefreshHarness(t, removable);
    await removableGit.sync();
    assert.equal(removableGit.context()?.repoKey, originHash("github.com/demo/removable"));
    rmSync(removable, { recursive: true, force: true });
    await removableGit.sync();
    assert.equal(removableGit.context()?.gitRepo, undefined);
    assert.equal(removableGit.context()?.repoKey, undefined);
    assert.equal(removableGit.context()?.gitPending, undefined);
  },
);

nodeTest(
  "forced git refresh detects git init inside a nested directory of an existing repository",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "git-nested-");
    const outer = initGitRepo(path.join(root, "outer-repo"));
    const nested = path.join(outer, "inner-repo");
    mkdirSync(nested, { recursive: true });

    const git = createGitRefreshHarness(t, nested);
    await git.sync();
    const outerProjectId = git.context()?.projectId;
    assert.equal(git.context()?.gitRepo, "outer-repo");
    assert.equal(git.context()?.gitBranch, "main");
    assert.ok(outerProjectId !== undefined);

    execFileSync(realGitPath(), ["init", "-q", "-b", "nested-branch", nested], { stdio: "ignore" });
    await git.forceRefresh();
    assert.equal(git.context()?.gitRepo, "inner-repo");
    assert.equal(git.context()?.gitBranch, "nested-branch");
    assert.notEqual(git.context()?.projectId, outerProjectId);
  },
);

nodeTest(
  "reftable repositories bypass native .git/HEAD caching and track branch switches via git",
  async (t) => {
    const root = makeGitTempDir(t, "reftable-repo-");
    const repo = path.join(root, "reftable-proj");
    mkdirSync(repo, { recursive: true });
    try {
      execFileSync(realGitPath(), ["init", "-q", "--ref-format=reftable", "-b", "main", repo], {
        stdio: "ignore",
      });
    } catch {
      t.skip("git on this host does not support --ref-format=reftable");
      return;
    }

    const git = createGitRefreshHarness(t, repo);
    await git.sync();
    assert.equal(git.context()?.gitRepo, "reftable-proj");
    assert.equal(git.context()?.gitBranch, "main");

    runRealGit(repo, ["checkout", "-q", "-b", "reftable-feature"]);
    await git.sync();
    assert.equal(git.context()?.gitBranch, "reftable-feature");
  },
);
