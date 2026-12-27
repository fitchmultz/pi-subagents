import "../support/isolated-home.ts";
import { test as nodeTest, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  filterProjectSessions,
  formatSessionTarget,
  readNativeGitHeadSnapshot,
  RepositoryIdentity,
  resolveSessionGitContext,
  resolveSessionProjectId,
  resolveSessionTarget,
  targetDisplayName,
  trackedRequestPaths,
} from "../../src/pi-intercom/session-targets.ts";
import {
  formatDeviceListings,
  formatSessionListSections,
} from "../../src/pi-intercom/ui/session-format.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";

const sessions = [
  { id: "abcdefgh-1111-2222-3333-444444444444", name: "worker" },
  { id: "abcdefgi-1111-2222-3333-444444444444", name: "reviewer" },
  { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefgh" },
] as const;

nodeTest("formatSessionTarget returns the shortest safe prefix across ids and names", () => {
  assert.equal(formatSessionTarget(sessions[0], sessions), "abcdefgh-");
  assert.equal(formatSessionTarget(sessions[1], sessions), "abcdefgi");
});

nodeTest("filtered lists disambiguate both neighboring IDs and names outside the view", () => {
  const peer = (id: string, name: string) => ({ id, name, cwd: "/repo", model: "fixture" });
  const rows = [
    peer("abcDEF01234-5", "middle"),
    peer("abcdef01235-6", "right"),
    peer("abcdef0122-4", "left"),
    peer("owner-id", "ABCDEF01234"),
  ];
  const listing = formatSessionListSections(rows, "owner-id", { query: "middle" });
  assert.match(listing, /middle \(abcDEF01234-\)/);
  assert.doesNotMatch(listing, /left|right/);
});

nodeTest("targetDisplayName adds a safe target when a name collides with another id prefix", () => {
  assert.equal(targetDisplayName(sessions[2], sessions), "abcdefgh (xyz00000)");
});

nodeTest("resolveSessionTarget rejects too-short id prefixes with a specific status", () => {
  const resolution = resolveSessionTarget(sessions, "abcdefg");
  assert.equal(resolution.status, "prefix_too_short");
  assert.deepEqual(
    resolution.matches.map((session) => session.id).sort(),
    [sessions[0].id, sessions[1].id].sort(),
  );
});

nodeTest("resolveSessionTarget resolves safe prefixes and reports name-prefix ambiguity", () => {
  assert.deepEqual(resolveSessionTarget(sessions, "abcdefgi").target, sessions[1]);
  const ambiguous = resolveSessionTarget(sessions, "abcdefgh");
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(
    ambiguous.matches.map((session) => session.id).sort(),
    [sessions[0].id, sessions[2].id].sort(),
  );
});

nodeTest("resolveSessionTarget accepts an exact short name that only overlaps its own id", () => {
  const selfOverlap = [{ id: "abcdefghi-1111-2222-3333-444444444444", name: "abc" }];
  const resolution = resolveSessionTarget(selfOverlap, "abc");
  assert.equal(resolution.status, "found");
  assert.equal(resolution.target, selfOverlap[0]);
});

nodeTest("resolveSessionProjectId matches a repository and linked worktree", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-"));
  const initialPath = process.env.PATH;
  try {
    const repo = path.join(root, "repo");
    const branchWorktree = path.join(root, "branch-worktree");
    const detachedWorktree = path.join(root, "feature-worktree");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "README.md"), "test\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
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
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "-b", "feat/visibility", branchWorktree, "HEAD"],
      {
        stdio: "ignore",
      },
    );
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"],
      { stdio: "ignore" },
    );
    mkdirSync(path.join(branchWorktree, "src"), { recursive: true });
    mkdirSync(path.join(detachedWorktree, "src"), { recursive: true });
    execFileSync("git", ["-C", repo, "config", "core.abbrev", "12"]);
    const headSha = execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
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

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const warmShimDir = path.join(root, "git-warm-shim");
    const warmFail = path.join(root, "git-warm-fail");
    mkdirSync(warmShimDir);
    writeFileSync(
      path.join(warmShimDir, "git"),
      `#!/bin/sh
if [ -e ${JSON.stringify(warmFail)} ]; then exit 1; fi
exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    process.env.PATH = warmShimDir;
    const identity = new RepositoryIdentity();
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    git("remote", "add", "origin", "https://example.com/team/one.git");
    const withoutGit = async () => {
      writeFileSync(warmFail, "");
      try {
        return await identity.lookup(branchWorktree);
      } finally {
        rmSync(warmFail, { force: true });
      }
    };
    assert.equal(await withoutGit(), undefined, "initial lookup fails without git");
    const key = await identity.lookup(branchWorktree);
    assert.ok(key !== undefined, "a failed origin lookup is retried with unchanged metadata");
    assert.equal(await withoutGit(), key, "a warm request needs no git executable");
    git("remote", "set-url", "origin", "https://example.com/team/two.git");
    const changed = await identity.lookup(branchWorktree);
    assert.ok(
      changed !== undefined && changed !== key,
      "linked checkout follows the common config",
    );
    execFileSync("git", ["-C", branchWorktree, "switch", "-q", "--detach"]);
    assert.equal(await withoutGit(), undefined, "worktree HEAD changes invalidate identity");
    assert.equal(await identity.lookup(branchWorktree), changed);

    // Global insteadOf and included config files invalidate RepositoryIdentity without dropping warm caching.
    const globalConfig = path.join(root, "global.gitconfig");
    const includedConfig = path.join(root, "included.gitconfig");
    writeFileSync(includedConfig, "");
    writeFileSync(globalConfig, `[include]\n  path = ${includedConfig}\n`);
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const beforeInclude = await identity.lookup(branchWorktree);
      assert.equal(beforeInclude, changed);
      assert.equal(await withoutGit(), beforeInclude, "warm lookup with global config avoids git");
      writeFileSync(
        includedConfig,
        '[url "https://example.org/rewritten/"]\n  insteadOf = https://example.com/team/\n',
      );
      const afterInclude = await identity.lookup(branchWorktree);
      assert.ok(
        afterInclude !== undefined && afterInclude !== beforeInclude,
        "included global insteadOf rule must invalidate cached RepositoryIdentity",
      );
      writeFileSync(
        globalConfig,
        '[url "https://example.net/other/"]\n  insteadOf = https://example.com/team/\n',
      );
      const afterGlobal = await identity.lookup(branchWorktree);
      assert.ok(
        afterGlobal !== undefined && afterGlobal !== afterInclude,
        "direct global insteadOf rule must invalidate cached RepositoryIdentity",
      );
    } finally {
      if (previousGlobal === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL;
      } else {
        process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      }
    }

    // Creating the resolved system gitconfig from `git var GIT_CONFIG_SYSTEM` invalidates cached identity.
    const shimDir = path.join(root, "git-shim");
    const systemConfig = path.join(root, "system.gitconfig");
    const systemFail = path.join(root, "git-system-fail");
    mkdirSync(shimDir);
    const shimPath = path.join(shimDir, "git");
    writeFileSync(
      shimPath,
      `#!/bin/sh
if [ -e ${JSON.stringify(systemFail)} ]; then exit 1; fi
if [ "$3" = "var" ] && [ "$4" = "GIT_CONFIG_SYSTEM" ]; then
  printf '%s\\n' ${JSON.stringify(systemConfig)}
  exit 0
fi
GIT_CONFIG_SYSTEM=${JSON.stringify(systemConfig)} exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    const previousSystem = process.env.GIT_CONFIG_SYSTEM;
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    const systemIdentity = new RepositoryIdentity();
    try {
      delete process.env.GIT_CONFIG_SYSTEM;
      delete process.env.GIT_CONFIG_NOSYSTEM;
      process.env.PATH = shimDir;
      const beforeSystem = await systemIdentity.lookup(branchWorktree);
      assert.equal(beforeSystem, changed);
      writeFileSync(systemFail, "");
      try {
        assert.equal(
          await systemIdentity.lookup(branchWorktree),
          beforeSystem,
          "warm lookup with missing resolved system gitconfig avoids git",
        );
      } finally {
        rmSync(systemFail, { force: true });
      }
      writeFileSync(
        systemConfig,
        '[url "https://example.edu/system-rewrite/"]\n  insteadOf = https://example.com/team/\n',
      );
      writeFileSync(systemFail, "");
      try {
        assert.equal(
          await systemIdentity.lookup(branchWorktree),
          undefined,
          "creating the first resolved system gitconfig must invalidate cached RepositoryIdentity",
        );
      } finally {
        rmSync(systemFail, { force: true });
      }
      const afterSystem = await systemIdentity.lookup(branchWorktree);
      assert.ok(
        afterSystem !== undefined && afterSystem !== beforeSystem,
        "system insteadOf rule must change RepositoryIdentity",
      );

      // A failed `git var GIT_CONFIG_SYSTEM` must not guess /etc/gitconfig and must keep lookups uncached.
      const fallbackShimDir = path.join(root, "git-shim-old");
      const fallbackFail = path.join(root, "git-fallback-fail");
      mkdirSync(fallbackShimDir);
      writeFileSync(
        path.join(fallbackShimDir, "git"),
        `#!/bin/sh
if [ -e ${JSON.stringify(fallbackFail)} ]; then exit 1; fi
if [ "$3" = "var" ] && [ "$4" = "GIT_CONFIG_SYSTEM" ]; then
  exit 1
fi
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      const fallbackIdentity = new RepositoryIdentity();
      process.env.PATH = fallbackShimDir;
      const beforeFallback = await fallbackIdentity.lookup(branchWorktree);
      assert.equal(beforeFallback, changed);
      writeFileSync(fallbackFail, "");
      try {
        assert.equal(
          await fallbackIdentity.lookup(branchWorktree),
          undefined,
          "failed git var GIT_CONFIG_SYSTEM must leave discovery uncacheable",
        );
      } finally {
        rmSync(fallbackFail, { force: true });
      }
    } finally {
      process.env.PATH = warmShimDir;
      if (previousSystem === undefined) {
        delete process.env.GIT_CONFIG_SYSTEM;
      } else {
        process.env.GIT_CONFIG_SYSTEM = previousSystem;
      }
      if (previousNoSystem === undefined) {
        delete process.env.GIT_CONFIG_NOSYSTEM;
      } else {
        process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
      }
    }

    // GIT_CONFIG only affects `git config`, not remote resolution; discovery must ignore it too.
    const standaloneGitConfig = path.join(root, "standalone.gitconfig");
    const localInclude = path.join(root, "local-included.gitconfig");
    writeFileSync(standaloneGitConfig, "[user]\n  name = Standalone\n");
    writeFileSync(localInclude, "");
    git("config", "--local", "include.path", localInclude);
    const previousGitConfig = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = standaloneGitConfig;
    try {
      const configIdentity = new RepositoryIdentity();
      const beforeLocalInclude = await configIdentity.lookup(branchWorktree);
      assert.equal(beforeLocalInclude, changed);
      writeFileSync(
        localInclude,
        '[url "https://example.dev/local-rewrite/"]\n  insteadOf = https://example.com/team/\n',
      );
      const afterLocalInclude = await configIdentity.lookup(branchWorktree);
      assert.ok(
        afterLocalInclude !== undefined && afterLocalInclude !== beforeLocalInclude,
        "local include must invalidate cached RepositoryIdentity despite GIT_CONFIG",
      );
    } finally {
      if (previousGitConfig === undefined) {
        delete process.env.GIT_CONFIG;
      } else {
        process.env.GIT_CONFIG = previousGitConfig;
      }
      git("config", "--local", "--unset", "include.path");
    }

    // Command-line includes supplied through GIT_CONFIG_COUNT must be stamped even when initially empty.
    const envInclude = path.join(root, "env-included.gitconfig");
    writeFileSync(envInclude, "");
    const previousCount = process.env.GIT_CONFIG_COUNT;
    const previousKey = process.env.GIT_CONFIG_KEY_0;
    const previousValue = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "include.path";
    process.env.GIT_CONFIG_VALUE_0 = envInclude;
    try {
      const envIdentity = new RepositoryIdentity();
      const beforeEnvInclude = await envIdentity.lookup(branchWorktree);
      assert.equal(beforeEnvInclude, changed);
      writeFileSync(
        envInclude,
        '[url "https://example.test/env-rewrite/"]\n  insteadOf = https://example.com/team/\n',
      );
      const afterEnvInclude = await envIdentity.lookup(branchWorktree);
      assert.ok(
        afterEnvInclude !== undefined && afterEnvInclude !== beforeEnvInclude,
        "command-line include file must invalidate cached RepositoryIdentity after population",
      );
    } finally {
      if (previousCount === undefined) {
        delete process.env.GIT_CONFIG_COUNT;
      } else {
        process.env.GIT_CONFIG_COUNT = previousCount;
      }
      if (previousKey === undefined) {
        delete process.env.GIT_CONFIG_KEY_0;
      } else {
        process.env.GIT_CONFIG_KEY_0 = previousKey;
      }
      if (previousValue === undefined) {
        delete process.env.GIT_CONFIG_VALUE_0;
      } else {
        process.env.GIT_CONFIG_VALUE_0 = previousValue;
      }
    }
  } finally {
    restoreEnvValue("PATH", initialPath);
    rmSync(root, { recursive: true, force: true });
  }
});

function gitVarFixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-var-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const unrelated = path.join(root, "unrelated");
  mkdirSync(repo);
  mkdirSync(unrelated);
  writeFileSync(path.join(repo, "README.md"), "test\n");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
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
      "initial",
    ],
    { stdio: "ignore" },
  );
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://example.com/team/one.git"], {
    stdio: "ignore",
  });
  return {
    root,
    repo,
    unrelated,
    realGit: execFileSync("which", ["git"], { encoding: "utf8" }).trim(),
  };
}

function setTestEnv(values: Record<string, string | undefined>): () => void {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return () => {
    for (const [key, value] of previous) {
      restoreEnvValue(key, value);
    }
  };
}

function restoreEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function countingGitShim(
  root: string,
  name: string,
  realGit: string,
): { readonly dir: string; readonly calls: () => number } {
  const dir = path.join(root, name);
  const log = path.join(root, `${name}.log`);
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0).length
      : 0;
  return { dir, calls };
}

function gitConfigVarSupported(name: "GIT_CONFIG_GLOBAL" | "GIT_CONFIG_SYSTEM"): boolean {
  const env = { ...process.env };
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_SYSTEM;
  delete env.GIT_CONFIG_NOSYSTEM;
  return spawnSync("git", ["var", name], { env }).status === 0;
}

nodeTest("XDG and home global configs both invalidate RepositoryIdentity", async (t) => {
  const { root, repo, realGit } = gitVarFixture(t);
  const configVarsSupported =
    gitConfigVarSupported("GIT_CONFIG_GLOBAL") && gitConfigVarSupported("GIT_CONFIG_SYSTEM");
  const shimDir = path.join(root, "git-xdg-shim");
  const log = path.join(root, "git-xdg.log");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const callCount = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0).length
      : 0;
  const globalHome = path.join(root, "global-home");
  const xdgConfigHome = path.join(root, "xdg-config-home");
  const xdgGitConfig = path.join(xdgConfigHome, "git", "config");
  const homeGitConfig = path.join(globalHome, ".gitconfig");
  mkdirSync(path.dirname(xdgGitConfig), { recursive: true });
  mkdirSync(globalHome, { recursive: true });
  writeFileSync(xdgGitConfig, "");
  writeFileSync(homeGitConfig, "");
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    HOME: globalHome,
    XDG_CONFIG_HOME: xdgConfigHome,
    GIT_CONFIG_GLOBAL: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const before = await identity.lookup(repo);
    assert.ok(before !== undefined);
    if (configVarsSupported) {
      const callsBefore = callCount();
      assert.equal(
        await identity.lookup(repo),
        before,
        "warm lookup with both global configs avoids git",
      );
      assert.equal(callCount(), callsBefore, "warm lookup with both global configs invokes no Git");
    }
    writeFileSync(
      homeGitConfig,
      '[url "https://example.test/home-rewrite/"]\n  insteadOf = https://example.com/team/\n',
    );
    const afterHome = await identity.lookup(repo);
    assert.ok(
      afterHome !== undefined && afterHome !== before,
      "~/.gitconfig must invalidate cached RepositoryIdentity",
    );
    writeFileSync(
      xdgGitConfig,
      '[url "https://example.dev/xdg-rewrite/"]\n  insteadOf = https://example.com/team/\n',
    );
    const afterXdg = await identity.lookup(repo);
    assert.ok(
      afterXdg !== undefined && afterXdg !== afterHome,
      "XDG global config must remain tracked alongside ~/.gitconfig",
    );
  } finally {
    restoreEnv();
  }
});

nodeTest("failed git var GIT_CONFIG_GLOBAL leaves discovery uncacheable", async (t) => {
  const { root, repo, realGit } = gitVarFixture(t);
  const shimDir = path.join(root, "git-shim-global");
  const fail = path.join(root, "git-global-fail");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
if [ -e ${JSON.stringify(fail)} ]; then exit 1; fi
if [ "$3" = "var" ] && [ "$4" = "GIT_CONFIG_GLOBAL" ]; then
  exit 1
fi
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const restoreEnv = setTestEnv({ PATH: shimDir });
  try {
    const identity = new RepositoryIdentity();
    assert.ok((await identity.lookup(repo)) !== undefined);
    writeFileSync(fail, "");
    try {
      assert.equal(
        await identity.lookup(repo),
        undefined,
        "failed git var GIT_CONFIG_GLOBAL must leave discovery uncacheable",
      );
    } finally {
      rmSync(fail, { force: true });
    }
  } finally {
    restoreEnv();
  }
});

nodeTest("GIT_CONFIG_NOSYSTEM preserves warm caching without git var", async (t) => {
  const { root, repo, realGit } = gitVarFixture(t);
  const globalConfigVarSupported = gitConfigVarSupported("GIT_CONFIG_GLOBAL");
  const shimDir = path.join(root, "git-nosystem-shim");
  const log = path.join(root, "git-nosystem.log");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  try {
    const identity = new RepositoryIdentity();
    const key = await identity.lookup(repo);
    assert.ok(key !== undefined);
    if (globalConfigVarSupported) {
      const callsBefore = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0).length;
      assert.equal(
        await identity.lookup(repo),
        key,
        "GIT_CONFIG_NOSYSTEM must preserve warm caching",
      );
      assert.equal(
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0).length,
        callsBefore,
        "warm GIT_CONFIG_NOSYSTEM lookup invokes no Git commands",
      );
    }
  } finally {
    restoreEnv();
  }
});

nodeTest("a cold stable lookup runs one Git query round and reuses cached var paths", async (t) => {
  const { root, repo, realGit } = gitVarFixture(t);
  const configVarsSupported =
    gitConfigVarSupported("GIT_CONFIG_GLOBAL") && gitConfigVarSupported("GIT_CONFIG_SYSTEM");
  const shimDir = path.join(root, "git-query-shim");
  const log = path.join(root, "git-queries.log");
  const emptySystemConfig = path.join(root, "empty-system.gitconfig");
  writeFileSync(emptySystemConfig, "");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
GIT_CONFIG_SYSTEM=${JSON.stringify(emptySystemConfig)} exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const key = await identity.lookup(repo);
    assert.ok(key !== undefined);
    const coldCalls = readFileSync(log, "utf8").trim().split("\n");
    for (const query of [
      " config --list ",
      " remote get-url ",
      " var GIT_CONFIG_GLOBAL",
      " var GIT_CONFIG_SYSTEM",
    ]) {
      assert.ok(
        coldCalls.filter((call) => call.includes(query)).length <= 1,
        `expected at most one ${query.trim()} query, got:\n${coldCalls.join("\n")}`,
      );
    }
    assert.equal(
      coldCalls.filter((call) => call.includes(" remote get-url ")).length,
      1,
      `expected one origin query, got:\n${coldCalls.join("\n")}`,
    );
    if (configVarsSupported) {
      assert.equal(
        coldCalls.length,
        4,
        `expected one cold Git query round, got:\n${coldCalls.join("\n")}`,
      );
    }
    if (configVarsSupported) {
      execFileSync(
        realGit,
        ["-C", repo, "remote", "set-url", "origin", "https://example.com/team/two.git"],
        { env: { ...process.env, GIT_CONFIG_SYSTEM: emptySystemConfig } },
      );
      const changed = await identity.lookup(repo);
      assert.ok(changed !== undefined && changed !== key);
      const addedCalls = readFileSync(log, "utf8").trim().split("\n").slice(coldCalls.length);
      assert.equal(
        addedCalls.length,
        2,
        `expected only config and origin queries after a stable-env edit, got:\n${addedCalls.join("\n")}`,
      );
      assert.ok(
        addedCalls.every((call) => !call.includes(" var ")),
        "stable environment must reuse cached git var config paths",
      );
    }
  } finally {
    restoreEnv();
  }
});

nodeTest("switching PATH invalidates cached git var config paths", async (t) => {
  if (!gitConfigVarSupported("GIT_CONFIG_GLOBAL") || !gitConfigVarSupported("GIT_CONFIG_SYSTEM")) {
    t.skip("host Git lacks GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM");
    return;
  }
  const { root, repo, realGit } = gitVarFixture(t);
  const log = path.join(root, "git-path.log");
  const systemA = path.join(root, "system-a.gitconfig");
  const systemB = path.join(root, "system-b.gitconfig");
  writeFileSync(systemA, "");
  writeFileSync(
    systemB,
    '[url "https://example.dev/second-git/"]\n  insteadOf = https://example.com/team/\n',
  );
  const makeGitShim = (name: string, tag: string, systemConfig: string): string => {
    const dir = path.join(root, name);
    mkdirSync(dir);
    writeFileSync(
      path.join(dir, "git"),
      `#!/bin/sh
printf '${tag} %s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$3" = "var" ] && [ "$4" = "GIT_CONFIG_SYSTEM" ]; then
  printf '%s\\n' ${JSON.stringify(systemConfig)}
  exit 0
fi
GIT_CONFIG_SYSTEM=${JSON.stringify(systemConfig)} exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    return dir;
  };
  const shimA = makeGitShim("git-path-a", "A", systemA);
  const shimB = makeGitShim("git-path-b", "B", systemB);
  const callCount = (tag: string) =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.startsWith(`${tag} `)).length
      : 0;
  const restoreEnv = setTestEnv({
    PATH: shimA,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const before = await identity.lookup(repo);
    assert.ok(before !== undefined);
    assert.ok(callCount("A") > 0);
    process.env.PATH = shimB;
    const switched = await identity.lookup(repo);
    assert.ok(switched !== undefined && switched !== before);
    assert.ok(callCount("B") > 0);
    const expected = await new RepositoryIdentity().lookup(repo);
    assert.ok(expected !== undefined && expected !== before);
    assert.equal(switched, expected);
    const warmCalls = callCount("B");
    assert.equal(
      await identity.lookup(repo),
      switched,
      "warm lookup under the same PATH returns the cached origin",
    );
    assert.equal(callCount("B"), warmCalls, "warm lookup under the same PATH avoids Git");
    writeFileSync(
      systemA,
      '[url "https://example.dev/old-git/"]\n  insteadOf = https://example.com/team/\n',
    );
    const retiredCalls = callCount("B");
    assert.equal(
      await identity.lookup(repo),
      switched,
      "config paths from the previous Git installation must not remain cached",
    );
    assert.equal(
      callCount("B"),
      retiredCalls,
      "editing a retired Git config must not invalidate the warm identity",
    );
  } finally {
    restoreEnv();
  }
});

nodeTest("mid-discovery repo include changes do not poison the cached identity", async (t) => {
  if (!gitConfigVarSupported("GIT_CONFIG_GLOBAL") || !gitConfigVarSupported("GIT_CONFIG_SYSTEM")) {
    t.skip("host Git lacks GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM");
    return;
  }
  const { root, repo, realGit } = gitVarFixture(t);
  const includeFile = path.join(root, "late.gitconfig");
  writeFileSync(
    includeFile,
    '[url "https://example.dev/late-one/"]\n  insteadOf = https://example.com/team/\n',
  );
  const shimDir = path.join(root, "git-race-shim");
  const marker = path.join(root, "mutated");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
if [ "$3" = "config" ] && [ ! -e ${JSON.stringify(marker)} ]; then
  ${JSON.stringify(realGit)} "$@"
  status=$?
  ${JSON.stringify(realGit)} -C ${JSON.stringify(repo)} config --local include.path ${JSON.stringify(includeFile)} || exit 1
  : > ${JSON.stringify(marker)}
  exit $status
fi
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const first = await identity.lookup(repo);
    assert.ok(first !== undefined);
    assert.ok(existsSync(marker), "shim must add the include during config discovery");
    assert.equal(
      execFileSync(realGit, ["-C", repo, "config", "--local", "--get", "include.path"], {
        encoding: "utf8",
      }).trim(),
      includeFile,
    );
    writeFileSync(
      includeFile,
      '[url "https://example.dev/late-two/"]\n  insteadOf = https://example.com/team/\n',
    );
    const second = await identity.lookup(repo);
    assert.ok(
      second !== undefined && second !== first,
      "an include added during discovery must not leave a stale cached origin",
    );
  } finally {
    restoreEnv();
  }
});

nodeTest("concurrent base config edit rereads origin without extra verification", async (t) => {
  if (!gitConfigVarSupported("GIT_CONFIG_GLOBAL") || !gitConfigVarSupported("GIT_CONFIG_SYSTEM")) {
    t.skip("host Git lacks GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM");
    return;
  }
  const { root, repo, realGit } = gitVarFixture(t);
  const originalKey = await new RepositoryIdentity().lookup(repo);
  assert.ok(originalKey !== undefined);
  const includeFile = path.join(root, "concurrent.gitconfig");
  writeFileSync(
    includeFile,
    '[url "https://example.dev/concurrent/"]\n  insteadOf = https://example.com/team/\n',
  );
  const shimDir = path.join(root, "git-concurrent-shim");
  const log = path.join(root, "git-concurrent.log");
  const configDone = path.join(root, "config-done");
  const mutated = path.join(root, "mutated");
  mkdirSync(shimDir);
  writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh
PATH=${JSON.stringify(`${shimDir}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`)}
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$3" = "config" ] && [ ! -e ${JSON.stringify(configDone)} ]; then
  ${JSON.stringify(realGit)} "$@"
  status=$?
  : > ${JSON.stringify(configDone)}
  exit $status
fi
if [ "$3" = "remote" ] && [ ! -e ${JSON.stringify(mutated)} ]; then
  while [ ! -e ${JSON.stringify(configDone)} ]; do sleep 0.01; done
  output=$(${JSON.stringify(realGit)} "$@") || exit 1
  ${JSON.stringify(realGit)} -C ${JSON.stringify(repo)} config --local include.path ${JSON.stringify(includeFile)} || exit 1
  : > ${JSON.stringify(mutated)}
  printf '%s\\n' "$output"
  exit 0
fi
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const first = await identity.lookup(repo);
    assert.ok(first !== undefined);
    assert.ok(existsSync(mutated), "shim must edit repo config after reading the old origin");
    assert.equal(
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0).length,
      5,
      "mismatch must retry only the origin read",
    );
    const expected = await new RepositoryIdentity().lookup(repo);
    assert.ok(expected !== undefined && expected !== originalKey);
    assert.equal(first, expected, "concurrent base config edit must retry verification");
  } finally {
    restoreEnv();
  }
});

nodeTest("removed includes do not remain in cached dependency files", async (t) => {
  if (!gitConfigVarSupported("GIT_CONFIG_GLOBAL") || !gitConfigVarSupported("GIT_CONFIG_SYSTEM")) {
    t.skip("host Git lacks GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM");
    return;
  }
  const { root, repo, realGit } = gitVarFixture(t);
  const includeFile = path.join(root, "removed.gitconfig");
  writeFileSync(
    includeFile,
    '[url "https://example.dev/removed-one/"]\n  insteadOf = https://example.com/team/\n',
  );
  execFileSync(realGit, ["-C", repo, "config", "--local", "include.path", includeFile], {
    stdio: "ignore",
  });
  const { dir: shimDir, calls } = countingGitShim(root, "git-removed-shim", realGit);
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const included = await identity.lookup(repo);
    assert.ok(included !== undefined);
    execFileSync(realGit, ["-C", repo, "config", "--local", "--unset", "include.path"], {
      stdio: "ignore",
    });
    const withoutInclude = await identity.lookup(repo);
    assert.ok(withoutInclude !== undefined && withoutInclude !== included);
    writeFileSync(
      includeFile,
      '[url "https://example.dev/removed-two/"]\n  insteadOf = https://example.com/team/\n',
    );
    const callsBefore = calls();
    assert.equal(
      await identity.lookup(repo),
      withoutInclude,
      "removed includes must not remain in cached dependency files",
    );
    assert.equal(
      calls(),
      callsBefore,
      "editing a retired include must not invalidate the warm identity",
    );
  } finally {
    restoreEnv();
  }
});

nodeTest("a cached config path that becomes unstatable clears on recovery", async (t) => {
  if (!gitConfigVarSupported("GIT_CONFIG_GLOBAL") || !gitConfigVarSupported("GIT_CONFIG_SYSTEM")) {
    t.skip("host Git lacks GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM");
    return;
  }
  const { root, repo, realGit } = gitVarFixture(t);
  const includeDir = path.join(root, "include-dir");
  const includeFile = path.join(includeDir, "active.gitconfig");
  mkdirSync(includeDir);
  writeFileSync(
    includeFile,
    '[url "https://example.dev/active/"]\n  insteadOf = https://example.com/team/\n',
  );
  execFileSync(realGit, ["-C", repo, "config", "--local", "include.path", includeFile], {
    stdio: "ignore",
  });
  const { dir: shimDir, calls } = countingGitShim(root, "git-enotdir-shim", realGit);
  const restoreEnv = setTestEnv({
    PATH: shimDir,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    const identity = new RepositoryIdentity();
    const included = await identity.lookup(repo);
    assert.ok(included !== undefined);
    execFileSync(realGit, ["-C", repo, "config", "--local", "--unset", "include.path"], {
      stdio: "ignore",
    });
    rmSync(includeDir, { recursive: true });
    writeFileSync(includeDir, "not a directory\n");
    const recovered = await identity.lookup(repo);
    assert.ok(recovered !== undefined && recovered !== included);
    const callsBeforeRefresh = calls();
    assert.equal(
      await identity.lookup(repo),
      recovered,
      "a poisoned cache clears and rediscovers the current config",
    );
    assert.ok(calls() > callsBeforeRefresh, "a cleared cache rediscovers through Git");
    const warmCalls = calls();
    assert.equal(
      await identity.lookup(repo),
      recovered,
      "the refreshed cache serves the recovered origin",
    );
    assert.equal(calls(), warmCalls, "the refreshed cache avoids Git on a warm lookup");
  } finally {
    restoreEnv();
  }
});

nodeTest("path verification rediscovers nested repositories under an unchanged cwd", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-tracked-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nested = path.join(root, "nested");
  mkdirSync(nested);
  writeFileSync(path.join(nested, "mod.ts"), "export {};");
  const init = (cwd: string) => {
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["-C", cwd, "add", "."]);
  };
  init(root);
  const verify = () => trackedRequestPaths(nested, ["mod.ts"]);
  assert.deepEqual(await verify(), ["nested/mod.ts"]);
  init(nested);
  assert.deepEqual(await verify(), ["mod.ts"]);
  rmSync(path.join(nested, ".git"), { recursive: true });
  assert.deepEqual(await verify(), ["nested/mod.ts"]);
});

nodeTest(
  "tracked paths honor core.worktree instead of the directory containing .git",
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-worktree-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const tree = path.join(root, "work");
    mkdirSync(tree);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "core.worktree", tree);
    writeFileSync(path.join(tree, "mod.ts"), "export {};");
    git("add", "mod.ts");
    assert.deepEqual(await trackedRequestPaths(tree, ["mod.ts"]), ["mod.ts"]);
  },
);

nodeTest("resolveSessionProjectId ignores inherited Git repository overrides", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-env-"));
  const previous = new Map(
    ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].map((key) => [key, process.env[key]]),
  );
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    execFileSync("git", ["init", "-q", first], { stdio: "ignore" });
    execFileSync("git", ["init", "-q", second], { stdio: "ignore" });
    process.env.GIT_DIR = path.join(first, ".git");
    process.env.GIT_COMMON_DIR = path.join(first, ".git");
    process.env.GIT_WORK_TREE = first;

    assert.notEqual(await resolveSessionProjectId(first), await resolveSessionProjectId(second));
    assert.equal((await resolveSessionGitContext(second)).gitRepo, "second");
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "resolveSessionProjectId runs Git outside the project checkout",
  { skip: process.platform === "win32" },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-cwd-"));
    const previousPath = process.env.PATH;
    try {
      const fakeBin = path.join(root, "bin");
      const project = path.join(root, "untrusted-project");
      const capturedCwd = path.join(root, "cwd.txt");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(
        path.join(fakeBin, "git"),
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(capturedCwd)}, process.cwd());\nconsole.log(${JSON.stringify(path.join(root, "common.git"))});\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;

      await resolveSessionProjectId(project);
      assert.equal(readFileSync(capturedCwd, "utf8"), path.dirname(process.execPath));
    } finally {
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest("filterProjectSessions includes the current checkout and linked worktrees only", () => {
  const projectSessions = filterProjectSessions(
    [
      { id: "current", cwd: "/repo", projectId: "project-a" },
      { id: "same-cwd", cwd: "/repo", projectId: "cwd-fallback" },
      { id: "worktree", cwd: "/worktrees/feature", projectId: "project-a" },
      { id: "unrelated", cwd: "/other", projectId: "project-b" },
    ],
    "current",
  );

  assert.deepEqual(
    projectSessions.map((session) => session.id),
    ["current", "same-cwd", "worktree"],
  );
  assert.deepEqual(filterProjectSessions(projectSessions, "missing"), []);
});

nodeTest("resolveSessionTarget rejects exact names that are unsafe too-short id prefixes", () => {
  const unsafe = [
    { id: "abcdefghi-1111-2222-3333-444444444444", name: "worker" },
    { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefg" },
  ] as const;
  const ambiguous = resolveSessionTarget(unsafe, "abcdefg");
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(
    ambiguous.matches.map((session) => session.id).sort(),
    [unsafe[0].id, unsafe[1].id].sort(),
  );
});

nodeTest(
  "formatSessionListSections tags case-folded duplicates across hidden projects, not unique or empty names",
  () => {
    const session = (id: string, name: string, cwd: string, projectId: string) => ({
      id,
      name,
      cwd,
      projectId,
      model: "fixture",
    });
    const listing = formatSessionListSections(
      [
        session("aaaaaaaa-1111", "Worker", "/repo", "project-a"),
        session("bbbbbbbb-1111", "worker", "/other", "project-b"),
        session("cccccccc-1111", "solo", "/repo", "project-a"),
        session("dddddddd-1111", "", "/repo", "project-a"),
        session("eeeeeeee-1111", "", "/repo", "project-a"),
      ],
      "aaaaaaaa-1111",
      { scope: "project" },
    );

    assert.match(listing, /• Worker \(aaaaaaaa\) — \/repo \(fixture\) \[self, target:aaaaaaaa\]/);
    assert.match(listing, /▸ \/repo \[same cwd\]/);
    assert.match(listing, /• solo \(cccccccc\) \(fixture\)/);
    assert.match(listing, /• Unnamed session \(dddddddd\) \(fixture\)/);
    assert.match(listing, /• Unnamed session \(eeeeeeee\) \(fixture\)/);
    assert.match(listing, /1 session in other projects hidden/);
    assert.doesNotMatch(listing, /target:(?:bbbbbbbb|cccccccc|dddddddd|eeeeeeee)/);
  },
);

nodeTest(
  "formatSessionListSections lists mains by project then name, then counts the caller's children",
  () => {
    const project = "a".repeat(64);
    const child = { rootSessionId: "lead-root", parentSessionId: "lead-root" };
    const peer = (id: string, name: string, cwd: string, extra: Partial<SessionInfo> = {}) => ({
      id,
      name,
      cwd,
      model: "fixture",
      ...extra,
    });
    // Broker order: mains and children interleaved, as registration left them.
    const group = [
      peer("lead0000-1", "lead", "/work/api", { projectId: project, rootSessionId: "lead-root" }),
      peer("kid10000-1", "kid-idle", "/work/api", { ...child, status: "idle" }),
      peer("zeta0000-1", "zeta", "/work/web", { projectId: "b".repeat(64) }),
      peer("kid20000-1", "kid-busy", "/work/web", { ...child, status: "thinking" }),
      peer("beta0000-1", "Beta", "/worktrees/api-fix", { projectId: project }),
      peer("remote-0001", "bridge-bot", "/work"),
      peer("kid30000-1", "kid-unknown", "/work/api", child),
      peer("alph0000-1", "alpha", "/work/api", { projectId: project }),
      peer("kid40000-1", "kid-idle-2", "/work/api", { ...child, status: "idle" }),
    ];
    const rowNames = (block = "") => [...block.matchAll(/^• (.+?) \(/gm)].map((match) => match[1]);
    const counted = /^\*\*Child sessions in your group \(4: 2 idle, 1 busy, 1 unknown\):\*\*/;

    const [current, mains, summary] = formatSessionListSections(group, "lead0000-1").split("\n\n");
    assert.deepEqual(rowNames(current), ["lead"]);
    assert.match(mains ?? "", /^\*\*Other main sessions \(4\):\*\*\n/);
    // Beta's worktree path sorts last, but it shares alpha's project, so it sits beside alpha.
    assert.deepEqual(rowNames(mains), ["bridge-bot", "alpha", "Beta", "zeta"]);
    assert.match(summary ?? "", counted);
    assert.deepEqual(rowNames(summary), []);
    assert.ok((summary ?? "").includes('`intercom({ action: "list", children: true })`'));

    const [, , rows] = formatSessionListSections(group, "lead0000-1", { children: true }).split(
      "\n\n",
    );
    assert.match(rows ?? "", counted);
    assert.deepEqual(rowNames(rows), ["kid-idle", "kid-idle-2", "kid-unknown", "kid-busy"]);

    const projectOnly = formatSessionListSections(group, "lead0000-1", { scope: "project" });
    assert.match(projectOnly, /\*\*Child sessions in your group \(3: 2 idle, 1 unknown\):\*\* /);
    assert.ok(
      projectOnly.includes('`intercom({ action: "list", scope: "project", children: true })`'),
    );

    const mainsOnly = group.filter((session) => session.parentSessionId === undefined);
    assert.doesNotMatch(formatSessionListSections(mainsOnly, "lead0000-1"), /child sessions/i);
    assert.match(
      formatSessionListSections(mainsOnly, "lead0000-1", { children: true }),
      /\n\n\*\*Child sessions in your group \(0\):\*\*$/,
    );
  },
);

nodeTest(
  "formatSessionListSections omits redundant state/worker_started/fresh last_seen and retains activity and errors",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        {
          id: "aaaaaaaa-1111",
          name: "restarted-main",
          cwd: "/repo",
          model: "fixture",
          status: "idle",
          startedAt: now - 45_000,
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        },
        {
          id: "bbbbbbbb-1111",
          name: "older-worker",
          cwd: "/repo",
          model: "fixture",
          status: "idle",
          startedAt: now - 7_200_000,
          lastSeen: now - 5_000,
          lastIntercomActivity: now - 120_000,
          lastTurnError: "401 Unauthorized",
        },
        {
          id: "cccccccc-1111",
          name: "legacy-peer",
          cwd: "/repo",
          model: "fixture",
          startedAt: 0,
        },
      ],
      "aaaaaaaa-1111",
    );

    assert.match(listing, /• restarted-main \(aaaaaaaa\) — \/repo \(fixture\) \[self, idle\]/);
    assert.match(listing, /▸ \/repo \[same cwd\]/);
    assert.match(
      listing,
      /• older-worker \(bbbbbbbb\) \(fixture\) \[idle, last_intercom_activity:2m ago, last_turn_error:401 Unauthorized\]/,
    );
    assert.doesNotMatch(listing, /worker_started:|state:|last_intercom_activity:none|last_seen:/);
    assert.doesNotMatch(listing, /• restarted-main[^\n]*last_turn_error:/);
  },
);

nodeTest(
  "formatSessionListSections renders git repo/branch and working_on claims when present and omits them when absent",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        {
          id: "aaaaaaaa-1111",
          name: "branch-peer",
          cwd: "/worktrees/psa-203",
          model: "fixture",
          gitRepo: "pi-subagents",
          gitBranch: "feat/psa-203",
          workingOn: "PSA-203 session visibility",
          status: "idle",
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        },
        {
          id: "bbbbbbbb-1111",
          name: "detached-peer",
          cwd: "/worktrees/detached",
          model: "fixture",
          gitRepo: "pi-subagents",
          gitBranch: "a1b2c3d",
          status: "idle",
          lastSeen: now - 3_000,
          lastIntercomActivity: 0,
        },
        {
          id: "cccccccc-1111",
          name: "plain-peer",
          cwd: "/tmp/scratch",
          model: "fixture",
          status: "idle",
          lastSeen: now - 4_000,
          lastIntercomActivity: 0,
        },
      ],
      "aaaaaaaa-1111",
    );

    assert.match(
      listing,
      /• branch-peer \(aaaaaaaa\) — \/worktrees\/psa-203 \(fixture\) · git: pi-subagents \(feat\/psa-203\) \[self, idle, working_on:PSA-203 session visibility\]/,
    );
    assert.match(
      listing,
      /• detached-peer \(bbbbbbbb\) — \/worktrees\/detached \(fixture\) · git: pi-subagents \(a1b2c3d\) \[idle\]/,
    );
    assert.doesNotMatch(listing, /• detached-peer[^\n]*working_on:/);
    assert.doesNotMatch(listing, /• plain-peer[^\n]*git:/);
    assert.doesNotMatch(listing, /• plain-peer[^\n]*working_on:/);
  },
);

nodeTest(
  "formatSessionListSections appends formatted claim age when workingOnUpdatedAt is present",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        {
          id: "aaaaaaaa-1111",
          name: "recent-peer",
          cwd: "/worktrees/a",
          model: "fixture",
          workingOn: "fixing auth",
          workingOnUpdatedAt: now - 15 * 60_000,
          status: "idle",
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        },
        {
          id: "bbbbbbbb-1111",
          name: "stale-peer",
          cwd: "/worktrees/b",
          model: "fixture",
          workingOn: "old migration",
          workingOnUpdatedAt: now - 2 * 3_600_000,
          status: "idle",
          lastSeen: now - 3_000,
          lastIntercomActivity: 0,
        },
      ],
      "aaaaaaaa-1111",
    );

    assert.match(listing, /working_on:fixing auth \(15m\)\]/);
    assert.match(listing, /working_on:old migration \(2h\)\]/);
  },
);

nodeTest(
  "formatDeviceListings prints one block per device: name@device rows, no sessions, each failure",
  () => {
    // A fixed device clock far from this machine's: ages must come from the device's `now`.
    const now = 1_000_000_000;
    const peer = (id: string, name: string, cwd: string, extra: Partial<SessionInfo>) => ({
      id,
      name,
      cwd,
      model: "fixture",
      ...extra,
    });
    const busy = {
      status: "tool:bash",
      lastSeen: now - 5_000,
      lastIntercomActivity: 0,
    };
    const laptop = {
      device: "laptop",
      now,
      sessions: [
        peer("pi-bbbbbbbb1", "web-build", "/work/web", busy),
        peer("pi-aaaaaaaa1", "api-fix", "/work/api", {
          status: "idle",
          startedAt: now - 1_800_000,
          lastSeen: now - 7_200_000,
          lastIntercomActivity: now - 120_000,
        }),
        peer("pi-cccccccc1", "Web-Build", "/work/web", busy),
      ],
    };
    const listings = [
      laptop,
      { device: "desk", now, sessions: [] },
      { device: "phone", failure: "unreachable (connect to host phone port 22: timed out)" },
      { device: "old-box", failure: "not listed: its pi-subagents has no cross-device command" },
    ];
    const footer =
      "**Other devices:** send reaches a main there by its target above, which ends in @device. last reads only the sessions of this device.";
    assert.equal(
      formatDeviceListings(listings),
      [
        "**Main sessions on laptop (3):**",
        "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
        "▸ /work/web",
        "• web-build@laptop (pi-bbbbb@laptop) (fixture) [tool:bash, target:pi-bbbbb@laptop]",
        "• Web-Build@laptop (pi-ccccc@laptop) (fixture) [tool:bash, target:pi-ccccc@laptop]",
        "",
        "**Main sessions on desk (0):** no Pi session is connected there.",
        "",
        "**phone:** unreachable (connect to host phone port 22: timed out)",
        "",
        "**old-box:** not listed: its pi-subagents has no cross-device command",
        "",
        footer,
      ].join("\n"),
    );
    assert.equal(
      formatDeviceListings(listings.slice(0, 2), " API "),
      [
        '**Main sessions on laptop matching "API" (1 of 3):**',
        "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
        "",
        "**Main sessions on desk (0):** no Pi session is connected there.",
        "",
        footer,
      ].join("\n"),
    );
    // A filter copied from a printed row ends in `@device` and finds that row on that device only.
    for (const copied of ["api-fix@laptop", "PI-AAAAA@Laptop"]) {
      assert.equal(
        formatDeviceListings([laptop, { ...laptop, device: "desk" }], copied),
        [
          `**Main sessions on laptop matching ${JSON.stringify(copied)} (1 of 3):**`,
          "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
          "",
          `**Main sessions on desk matching ${JSON.stringify(copied)} (0 of 3):**`,
          "",
          footer,
        ].join("\n"),
      );
    }
  },
);
