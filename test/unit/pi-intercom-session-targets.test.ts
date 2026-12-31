import "../support/isolated-home.ts";
import { test as nodeTest, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  filterProjectSessions,
  formatSessionTarget,
  GIT_QUERY_TIMEOUT_MS,
  incompleteGitLookup,
  lookupRepositoryIdentity,
  readNativeGitHeadSnapshot,
  resolveGitHeadContext,
  resolveSessionGitContext,
  resolveSessionProjectId,
  resolveSessionTarget,
  sessionNameConflicts,
  trackedRequestPaths,
} from "../../src/pi-intercom/session-targets.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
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

nodeTest("the roster detects other IDs' names and prefixes but allows self-overlap", () => {
  const extra = {
    duplicate: { id: "duplicate-1111", name: " Worker " },
    selfOverlap: { id: "self-overlap-1111", name: " Self " },
    shortOverlap: { id: "short-1111", name: " abc " },
  };
  const conflicts = sessionNameConflicts([...sessions, ...Object.values(extra)]);
  assert.equal(conflicts(sessions[0]), true);
  assert.equal(conflicts(sessions[1]), false);
  assert.equal(conflicts(sessions[2]), true);
  assert.equal(conflicts(extra.duplicate), true);
  assert.equal(conflicts(extra.selfOverlap), false);
  assert.equal(conflicts(extra.shortOverlap), true);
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

nodeTest("resolveSessionTarget never routes a blank target to a session", () => {
  const peers = [{ id: "abc", name: " " }, { id: "def" }];
  for (const target of ["", " \t "]) {
    assert.deepEqual(resolveSessionTarget(peers, target), { status: "none", matches: [] });
  }
});

function originHash(hostAndPath: string): string {
  return createHash("sha256").update(hostAndPath).digest("hex");
}

function setOrigin(repo: string, origin: string): void {
  const existing = spawnSync("git", ["-C", repo, "remote", "get-url", "origin"], {
    stdio: "ignore",
  });
  const action = existing.status === 0 ? "set-url" : "add";
  execFileSync("git", ["-C", repo, "remote", action, "origin", origin], { stdio: "ignore" });
}

function initGitRepo(repo: string, origin?: string): void {
  mkdirSync(repo, { recursive: true });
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
  if (origin !== undefined) {
    execFileSync("git", ["-C", repo, "remote", "add", "origin", origin], { stdio: "ignore" });
  }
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

function gitFixture(t: TestContext): { readonly root: string; readonly repo: string } {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-"));
  const restoreEnv = setTestEnv({
    GIT_CONFIG: undefined,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: path.join(root, "xdg"),
  });
  t.after(() => {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, "repo");
  initGitRepo(repo, "https://example.com/team/one.git");
  return { root, repo };
}

nodeTest("resolveSessionProjectId matches a repository and linked worktree", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"], {
    stdio: "ignore",
  });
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
});

nodeTest("lookupRepositoryIdentity resolves linked worktree and submodule origins", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "worktree");
  const child = path.join(root, "child");
  initGitRepo(repo, "https://example.com/team/one.git");
  initGitRepo(child, "https://github.com/demo/child.git");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "feat", worktree], {
    stdio: "ignore",
  });
  execFileSync(
    "git",
    ["-C", repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "sub"],
    { stdio: "ignore" },
  );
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
      "submodule",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "git",
    [
      "-C",
      path.join(repo, "sub"),
      "remote",
      "set-url",
      "origin",
      "https://github.com/demo/child.git",
    ],
    { stdio: "ignore" },
  );
  const repoKey = await lookupRepositoryIdentity(repo);
  assert.equal(repoKey, originHash("example.com/team/one"));
  assert.equal(await lookupRepositoryIdentity(worktree), repoKey);
  const childKey = await lookupRepositoryIdentity(path.join(repo, "sub"));
  assert.equal(childKey, originHash("github.com/demo/child"));
  assert.notEqual(childKey, repoKey);
  assert.deepEqual(await trackedRequestPaths(repo, ["sub"]), ["sub"]);
  execFileSync("git", ["-C", repo, "submodule", "deinit", "-f", "--", "sub"], {
    stdio: "ignore",
  });
  mkdirSync(path.join(repo, "empty"));
  assert.deepEqual(await trackedRequestPaths(repo, ["sub", "empty"]), ["sub"]);
  setOrigin(repo, "https://example.com/team/two.git");
  assert.equal(await lookupRepositoryIdentity(worktree), originHash("example.com/team/two"));
  assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/two"));
});

nodeTest(
  "lookupRepositoryIdentity normalizes URLs and handles missing or non-repository origins",
  async (t) => {
    const { root, repo } = gitFixture(t);
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));

    for (const origin of [
      "https://github.com/Demo/Core.git",
      "https://github.com/demo/core",
      "git@github.com:demo/core",
      "git@github.com-work:Demo/Core.git",
      "ssh://git@github.com-personal:22/Demo/Core.git",
      "ssh://git@github.com/Demo/Core.git",
      "ssh://git@GITHUB.COM:22/Demo/Core.git",
      "ssh://git@SSH.GITHUB.COM:443/Demo/Core.git",
      "git://github.com:9418/Demo/Core.git",
    ]) {
      setOrigin(repo, origin);
      assert.equal(
        await lookupRepositoryIdentity(repo),
        originHash("github.com/demo/core"),
        origin,
      );
    }
    setOrigin(repo, "ssh://git@github.com:2222/Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("github.com:2222/Demo/Core"));
    setOrigin(repo, "ssh://git@ssh.github.com:2222/Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("ssh.github.com:2222/Demo/Core"));
    setOrigin(repo, "https://ssh.github.com:443/Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("ssh.github.com/Demo/Core"));
    setOrigin(repo, "ssh://git@example.com:443/Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com:443/Demo/Core"));
    setOrigin(repo, "git@github.com-evil.com:Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("github.com-evil.com/Demo/Core"));
    setOrigin(repo, "https://github.com/demo/other.git");
    assert.notEqual(await lookupRepositoryIdentity(repo), originHash("github.com/demo/core"));
    for (const origin of [
      "https://git.workos.cloud/org/repo.git",
      "alto::<binding>::https://git.workos.cloud/org/repo.git",
      "helper::one::two::ssh://git@git.workos.cloud/org/repo.git",
      "helper::git@git.workos.cloud:org/repo.git",
      "git@git.workos.cloud:/org/repo.git",
      "helper::git@git.workos.cloud:/org/repo.git",
    ]) {
      setOrigin(repo, origin);
      assert.equal(await lookupRepositoryIdentity(repo), originHash("git.workos.cloud/org/repo"));
    }
    setOrigin(repo, "helper::git@github.com-work:Demo/Core.git");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("github.com/demo/core"));

    const noOrigin = path.join(root, "no-origin");
    initGitRepo(noOrigin);
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, path.join(root, "local-repo"));
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, "file:///tmp/example.git");
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, "helper::file:///tmp/example.git");
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, "helper::/tmp/example.git");
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, "C:/Users/dev/example.git");
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    setOrigin(noOrigin, "helper::C:/Users/dev/example.git");
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);

    const unrelated = path.join(root, "unrelated");
    mkdirSync(unrelated);
    assert.equal(await lookupRepositoryIdentity(unrelated), undefined);
  },
);

nodeTest(
  "lookupRepositoryIdentity resolves relative and symlink-relative cwd paths from the caller",
  async (t) => {
    const { root, repo } = gitFixture(t);
    const nested = path.join(repo, "nested");
    mkdirSync(nested);
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      assert.equal(
        await lookupRepositoryIdentity(path.relative(root, repo)),
        originHash("example.com/team/one"),
      );
      if (process.platform !== "win32") {
        const alias = path.join(root, "alias");
        symlinkSync(nested, alias, "dir");
        assert.equal(
          await lookupRepositoryIdentity(`${alias}${path.sep}..`),
          originHash("example.com/team/one"),
        );
      }
    } finally {
      process.chdir(previousCwd);
    }
  },
);

nodeTest(
  "lookupRepositoryIdentity ignores transport rewrites but falls back for an unparseable origin",
  async (t) => {
    const { root, repo } = gitFixture(t);
    const baseline = originHash("example.com/team/one");
    assert.equal(await lookupRepositoryIdentity(repo), baseline);
    const globalConfig = path.join(root, "global.gitconfig");
    const includedConfig = path.join(root, "included.gitconfig");
    writeFileSync(includedConfig, "");
    writeFileSync(globalConfig, "");
    execFileSync("git", ["config", "--file", globalConfig, "include.path", includedConfig], {
      stdio: "ignore",
    });
    const restoreEnv = setTestEnv({ GIT_CONFIG_GLOBAL: globalConfig });
    try {
      assert.equal(await lookupRepositoryIdentity(repo), baseline);
      writeFileSync(
        includedConfig,
        '[url "https://example.org/rewritten/"]\n  insteadOf = https://example.com/team/\n',
      );
      assert.equal(await lookupRepositoryIdentity(repo), baseline);
      writeFileSync(
        globalConfig,
        '[url "https://example.net/other/"]\n  insteadOf = https://example.com/team/\n',
      );
      assert.equal(await lookupRepositoryIdentity(repo), baseline);
      setOrigin(repo, "local-alias/one.git");
      writeFileSync(
        globalConfig,
        '[url "https://example.net/other/"]\n  insteadOf = local-alias/\n',
      );
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.net/other/one"));
    } finally {
      restoreEnv();
    }
  },
);

nodeTest(
  "repository identity keeps the first fetch URL with a large mirrored origin",
  async (t) => {
    const { root, repo } = gitFixture(t);
    const mirrors = path.join(root, "mirrors.gitconfig");
    writeFileSync(
      mirrors,
      '[remote "origin"]\n' +
        Array.from(
          { length: 80 },
          (_, i) =>
            `  url = https://mirror-${i}.example/automated-replica-for-project/team/one.git\n`,
        ).join(""),
    );
    execFileSync("git", ["-C", repo, "config", "include.path", mirrors]);
    const values = execFileSync("git", [
      "-C",
      repo,
      "config",
      "--null",
      "--get-all",
      "remote.origin.url",
    ]);
    assert.ok(values.byteLength > 4_096);
    const fetchUrl = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], {
      encoding: "utf8",
    }).trim();
    assert.equal(fetchUrl, "https://example.com/team/one.git");
    const expected = originHash("example.com/team/one");
    assert.equal(await lookupRepositoryIdentity(repo), expected);
    assert.equal((await resolveSessionGitContext(repo)).repoKey, expected);
  },
);

nodeTest(
  "uses the first fetch URL after a reset and resolves SCP-like shorthand in Git",
  async (t) => {
    const { repo } = gitFixture(t);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "--add", "remote.origin.url", "");
    git("config", "--add", "remote.origin.url", "work:team/repo.git");
    git("config", "--add", "remote.origin.url", "https://mirror.example/team/repo.git");
    for (const host of ["one.example", "two.example"]) {
      const key = `url.https://${host}/.insteadOf`;
      git("config", key, "work:");
      assert.equal(await lookupRepositoryIdentity(repo), originHash(`${host}/team/repo`));
      git("config", "--unset", key);
    }
    assert.equal(await lookupRepositoryIdentity(repo), originHash("work/team/repo"));

    git("config", "--add", "remote.origin.url", "");
    git("config", "url.https://unconfigured.example/.insteadOf", "origin");
    assert.equal(await lookupRepositoryIdentity(repo), undefined);
    git("config", "--add", "remote.origin.url", "https://canonical.example/team/repo.git");
    git("config", "url.https://transport.example/.insteadOf", "https://canonical.example/");
    assert.equal(await lookupRepositoryIdentity(repo), originHash("canonical.example/team/repo"));
  },
);

nodeTest(
  "asks Git to expand the selected fetch record without putting its value in argv",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = gitFixture(t);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const git = (...args: string[]) =>
      execFileSync(realGit, ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const value = "work:team/private-repo.git";
    git("config", "url.https://selected.example/.insteadOf", "work:");
    const config = path.join(repo, ".git", "config");
    const original = path.join(root, "original.conf");
    writeFileSync(original, readFileSync(config));
    git("config", "--add", "remote.origin.url", "");
    git("config", "--add", "remote.origin.url", value);
    const bin = path.join(root, "bin");
    const argv = path.join(root, "argv");
    mkdirSync(bin);
    // Put the original fetch URL back just as Git is asked to expand the
    // selected record. Older Git similarly sees that URL first after a reset.
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
set -e
case " $* " in
  *" ls-remote --get-url "*)
    printf '%s\\n' "$@" > ${shellQuote(argv)}
    /bin/mv ${shellQuote(original)} ${shellQuote(config)}
    ;;
esac
exec ${shellQuote(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    t.after(setTestEnv({ PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}` }));
    const expanded = await lookupRepositoryIdentity(repo);
    assert.equal(git("ls-remote", "--get-url", "--", "origin"), "https://example.com/team/one.git");
    assert.doesNotMatch(readFileSync(argv, "utf8"), /work:team\/private-repo\.git/u);
    assert.equal(expanded, originHash("selected.example/team/private-repo"));
  },
);

nodeTest("expands helper shorthand without rewriting qualified helper identity", async (t) => {
  const { repo } = gitFixture(t);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const raw = "helper::work:team/repo.git";
  git("config", "remote.origin.url", raw);
  for (const host of ["first.example", "second.example"]) {
    const key = `url.https://${host}/.insteadOf`;
    git("config", key, "helper::work:");
    assert.equal(git("ls-remote", "--get-url", "--", "origin"), `https://${host}/team/repo.git`);
    assert.equal(await lookupRepositoryIdentity(repo), originHash(`${host}/team/repo`));
    git("config", "--unset", key);
  }
  assert.equal(await lookupRepositoryIdentity(repo), originHash("work/team/repo"));
  for (const [origin, identity] of [
    ["helper::git@git.example:team/repo.git", "git.example/team/repo"],
    ["helper::ssh://git@[2001:db8::a:2]/team/repo.git", "[2001:db8::a:2]/team/repo"],
  ] as const) {
    git("config", "remote.origin.url", origin);
    const replacement = "https://transport.example/other.git";
    const key = `url.${replacement}.insteadOf`;
    git("config", key, origin);
    assert.equal(git("ls-remote", "--get-url", "--", "origin"), replacement);
    assert.equal(await lookupRepositoryIdentity(repo), originHash(identity));
    git("config", "--unset", key);
  }
});

nodeTest("an unborn bare checkout exposes its symbolic branch and configured origin", async (t) => {
  const { root } = gitFixture(t);
  const bare = path.join(root, "unborn.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=ready", bare]);
  execFileSync("git", [
    "-C",
    bare,
    "config",
    "remote.origin.url",
    "https://bare.example/team/repo",
  ]);
  const context = await resolveSessionGitContext(bare);
  assert.equal(context.gitBranch, "ready");
  assert.equal(context.repoKey, originHash("bare.example/team/repo"));
});

nodeTest("lookupRepositoryIdentity honors local includes despite GIT_CONFIG", async (t) => {
  const { root, repo } = gitFixture(t);
  const localInclude = path.join(root, "local-included.gitconfig");
  const standaloneGitConfig = path.join(root, "standalone.gitconfig");
  writeFileSync(localInclude, "");
  writeFileSync(standaloneGitConfig, "[user]\n  name = Standalone\n");
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
  execFileSync("git", ["-C", repo, "config", "--local", "include.path", localInclude], {
    stdio: "ignore",
  });
  setOrigin(repo, "https://example.com/team/one.git");
  const restoreEnv = setTestEnv({ GIT_CONFIG: standaloneGitConfig });
  try {
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
    writeFileSync(
      localInclude,
      '[remote "origin"]\n  url = https://example.dev/local-rewrite/one.git\n',
    );
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.dev/local-rewrite/one"));
  } finally {
    restoreEnv();
    execFileSync("git", ["-C", repo, "config", "--local", "--unset", "include.path"], {
      stdio: "ignore",
    });
  }
});

for (const probe of ["raw records", "expanded paths"]) {
  nodeTest(
    `Git config overflow in ${probe} preserves verified identity without caching`,
    async (t) => {
      const { root, repo } = gitFixture(t);
      const expandPaths = probe === "expanded paths";
      if (expandPaths) {
        const home = path.join(root, "home".padEnd(128, "x"));
        mkdirSync(home);
        t.after(setTestEnv({ HOME: home, USERPROFILE: home }));
      }
      const previous = await resolveSessionGitContext(repo);
      const initial = originHash("example.com/team/one");
      const updated = originHash("example.com/team/two");
      assert.equal(previous.repoKey, initial);
      setOrigin(repo, "https://example.com/team/two.git");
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

nodeTest("resolveSessionGitContext follows edits to an included local origin URL", async (t) => {
  const { root, repo } = gitFixture(t);
  const include = path.join(root, "local-origin.gitconfig");
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
  execFileSync("git", ["-C", repo, "config", "--local", "include.path", include]);

  writeFileSync(include, '[remote "origin"]\n  url = https://example.dev/team/one.git\n');
  const first = await resolveSessionGitContext(repo);
  assert.equal(first.repoKey, originHash("example.dev/team/one"));

  writeFileSync(include, '[remote "origin"]\n  url = https://example.dev/team/two.git\n');
  const second = await resolveSessionGitContext(repo);
  assert.equal(second.repoKey, originHash("example.dev/team/two"));
  assert.equal(second.projectId, first.projectId);
});

nodeTest("lookupRepositoryIdentity ignores edits to a removed local include", async (t) => {
  const { root, repo } = gitFixture(t);
  const includeFile = path.join(root, "removed-include.gitconfig");
  writeFileSync(
    includeFile,
    '[remote "origin"]\n  url = https://example.dev/removed-one/one.git\n',
  );
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
  execFileSync("git", ["-C", repo, "config", "--local", "include.path", includeFile], {
    stdio: "ignore",
  });
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "--add",
    "remote.origin.url",
    "https://example.com/team/one.git",
  ]);
  assert.equal(await lookupRepositoryIdentity(repo), originHash("example.dev/removed-one/one"));
  execFileSync("git", ["-C", repo, "config", "--local", "--unset", "include.path"], {
    stdio: "ignore",
  });
  const withoutInclude = await lookupRepositoryIdentity(repo);
  assert.equal(withoutInclude, originHash("example.com/team/one"));
  writeFileSync(
    includeFile,
    '[remote "origin"]\n  url = https://example.dev/removed-two/one.git\n',
  );
  assert.equal(await lookupRepositoryIdentity(repo), withoutInclude);
});

nodeTest(
  "lookupRepositoryIdentity honors command-line includes from GIT_CONFIG_COUNT",
  async (t) => {
    const { root, repo } = gitFixture(t);
    const envInclude = path.join(root, "env-included.gitconfig");
    writeFileSync(envInclude, "");
    const restoreEnv = setTestEnv({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "include.path",
      GIT_CONFIG_VALUE_0: envInclude,
    });
    try {
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
      execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
      writeFileSync(
        envInclude,
        '[remote "origin"]\n  url = https://example.test/env-rewrite/one.git\n',
      );
      assert.equal(
        await lookupRepositoryIdentity(repo),
        originHash("example.test/env-rewrite/one"),
      );
    } finally {
      restoreEnv();
    }
  },
);

nodeTest(
  "lookupRepositoryIdentity honors ~/.gitconfig and XDG_CONFIG_HOME global configs",
  async (t) => {
    const { root, repo } = gitFixture(t);
    const home = path.join(root, "home");
    const xdgConfigHome = path.join(root, "xdg-config");
    const homeConfig = path.join(home, ".gitconfig");
    const xdgConfig = path.join(xdgConfigHome, "git", "config");
    mkdirSync(path.dirname(xdgConfig), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(homeConfig, "");
    writeFileSync(xdgConfig, "");
    const restoreEnv = setTestEnv({
      HOME: home,
      XDG_CONFIG_HOME: xdgConfigHome,
      GIT_CONFIG_GLOBAL: undefined,
    });
    try {
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
      execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
      writeFileSync(
        homeConfig,
        '[remote "origin"]\n  url = https://example.com/home-rewrite/one.git\n',
      );
      assert.equal(
        await lookupRepositoryIdentity(repo),
        originHash("example.com/home-rewrite/one"),
      );
      writeFileSync(homeConfig, "");
      writeFileSync(
        xdgConfig,
        '[remote "origin"]\n  url = https://example.com/xdg-rewrite/one.git\n',
      );
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/xdg-rewrite/one"));
    } finally {
      restoreEnv();
    }
  },
);

nodeTest("lookupRepositoryIdentity honors GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM", async (t) => {
  const { root, repo } = gitFixture(t);
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
  const systemConfig = path.join(root, "system.gitconfig");
  writeFileSync(
    systemConfig,
    '[remote "origin"]\n  url = https://example.edu/system-rewrite/one.git\n',
  );
  const restoreEnv = setTestEnv({
    GIT_CONFIG_SYSTEM: systemConfig,
    GIT_CONFIG_NOSYSTEM: undefined,
  });
  try {
    assert.equal(
      await lookupRepositoryIdentity(repo),
      originHash("example.edu/system-rewrite/one"),
    );
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    assert.equal(await lookupRepositoryIdentity(repo), undefined);
  } finally {
    restoreEnv();
  }
});

nodeTest(
  "lookupRepositoryIdentity follows Git from the current PATH",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = gitFixture(t);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const systemA = path.join(root, "system-a.gitconfig");
    const systemB = path.join(root, "system-b.gitconfig");
    execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
    writeFileSync(systemA, '[remote "origin"]\n  url = https://example.com/team/one.git\n');
    writeFileSync(systemB, '[remote "origin"]\n  url = https://example.dev/second-git/one.git\n');
    const makeGitShim = (name: string, systemConfig: string): string => {
      const dir = path.join(root, name);
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, "git"),
        `#!/bin/sh
export GIT_CONFIG_SYSTEM=${shellQuote(systemConfig)}
exec ${shellQuote(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      return dir;
    };
    const shimA = makeGitShim("git-path-a", systemA);
    const shimB = makeGitShim("git-path-b", systemB);
    const restoreEnv = setTestEnv({
      PATH: shimA,
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_NOSYSTEM: undefined,
    });
    try {
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
      process.env["PATH"] = shimB;
      assert.equal(await lookupRepositoryIdentity(repo), originHash("example.dev/second-git/one"));
    } finally {
      restoreEnv();
    }
  },
);

nodeTest(
  "lookupRepositoryIdentity times out a hung Git command",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-timeout-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fakeBin = path.join(root, "bin");
    mkdirSync(fakeBin);
    writeFileSync(
      path.join(fakeBin, "git"),
      `#!${process.execPath}\nsetTimeout(() => console.log("https://example.com/team/one.git"), 5000);\n`,
      { mode: 0o755 },
    );
    const restoreEnv = setTestEnv({
      PATH: `${fakeBin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    });
    try {
      const started = Date.now();
      assert.equal(await lookupRepositoryIdentity(root), undefined);
      const elapsed = Date.now() - started;
      assert.ok(
        elapsed >= GIT_QUERY_TIMEOUT_MS / 2,
        `lookup must wait for the Git timeout instead of failing immediately (${elapsed}ms)`,
      );
    } finally {
      restoreEnv();
    }
  },
);

nodeTest(
  "checkout identity retries timed-out Git and resolves the origin for each worktree",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { root, repo } = gitFixture(t);
    const worktree = path.join(root, "linked");
    execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", worktree]);
    const shim = path.join(root, "bin");
    const log = path.join(root, "calls");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    mkdirSync(shim);
    writeFileSync(
      path.join(shim, "git"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(log)}
if [ "$3" = "$STALL_GIT" ]; then
  printf 'https://example.org/partial.git\\n'
  exec /bin/sleep 5
fi
exec ${shellQuote(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    const restore = setTestEnv({
      PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}`,
      STALL_GIT: "config",
    });
    t.after(restore);
    assert.equal((await resolveSessionGitContext(repo)).repoKey, undefined);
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
      /Failed to locate the Git checkout/,
    );
    delete process.env["STALL_GIT"];
    assert.deepEqual(await trackedRequestPaths(repo, ["README.md"]), ["README.md"]);
  },
);

nodeTest(
  "transient non-timeout git rev-parse errors preserve same-checkout identity while settled no-repo and checkout switches clear",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = gitFixture(t);
    const otherRepo = path.join(root, "other");
    const worktree = path.join(root, "linked");
    const nested = path.join(repo, "nested");
    initGitRepo(otherRepo, "https://example.com/team/other.git");
    execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", worktree]);
    mkdirSync(nested, { recursive: true });

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = path.join(root, "fail-bin");
    mkdirSync(shim);
    writeFileSync(
      path.join(shim, "git"),
      `#!/bin/sh
if [ "$3" = "rev-parse" ] && [ -n "$FAIL_REV_PARSE_CODE" ]; then
  if [ -n "$FAIL_REV_PARSE_STDERR" ]; then
    printf '%s\\n' "$FAIL_REV_PARSE_STDERR" >&2
  fi
  exit "$FAIL_REV_PARSE_CODE"
fi
exec ${shellQuote(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    const restore = setTestEnv({
      PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}`,
      FAIL_REV_PARSE_CODE: undefined,
      FAIL_REV_PARSE_STDERR: undefined,
    });
    t.after(restore);

    const good = await resolveSessionGitContext(repo);
    assert.equal(good.repoKey, originHash("example.com/team/one"));
    assert.equal(good.gitBranch, "main");

    // 1. Non-timeout exit 1 after branch switch preserves valid prior same-checkout identity.
    execFileSync(realGit, ["-C", repo, "switch", "-q", "-c", "feat/transient"]);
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
    assert.deepEqual(recovered, {
      ...good,
      gitBranch: "feat/transient",
    });

    // 4. Real cwd switch (to another repo or related worktree) must not carry over stale identity.
    process.env["FAIL_REV_PARSE_CODE"] = "1";
    const movedRepo = await resolveSessionGitContext(otherRepo, undefined, recovered);
    assert.equal(movedRepo.cwd, otherRepo);
    assert.equal(movedRepo.repoKey, undefined);
    assert.equal(movedRepo.gitRepo, undefined);
    assert.equal(movedRepo.gitBranch, undefined);
    assert.equal(movedRepo.gitPending, true);

    const movedWorktree = await resolveSessionGitContext(worktree, undefined, recovered);
    assert.equal(movedWorktree.cwd, worktree);
    assert.equal(movedWorktree.repoKey, undefined);
    assert.equal(movedWorktree.gitRepo, undefined);
    assert.equal(movedWorktree.gitBranch, undefined);
    assert.equal(movedWorktree.gitPending, true);

    // 5. New nested repo under the same cwd must not preserve the outer repo's identity on transient error.
    delete process.env["FAIL_REV_PARSE_CODE"];
    const outerNested = await resolveSessionGitContext(nested);
    assert.equal(outerNested.projectId, good.projectId);
    assert.equal(outerNested.repoKey, good.repoKey);
    execFileSync(realGit, ["init", "-q", "-b", "inner-main", nested]);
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
    const linkedGitDir = execFileSync(
      realGit,
      ["-C", worktree, "rev-parse", "--absolute-git-dir"],
      {
        encoding: "utf8",
      },
    ).trim();
    rmSync(linkedGitDir, { recursive: true, force: true });
    const prunedWorktree = await resolveSessionGitContext(worktree, undefined, linkedGood);
    assert.equal(prunedWorktree.repoKey, undefined);
    assert.equal(prunedWorktree.gitRepo, undefined);
    assert.equal(prunedWorktree.gitBranch, undefined);
    assert.equal(prunedWorktree.gitPending, undefined);

    const removable = path.join(root, "removable");
    initGitRepo(removable, "https://example.com/team/removable.git");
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
      const { root, repo } = gitFixture(t);
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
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

      const shim = path.join(root, "bin");
      mkdirSync(shim);
      writeFileSync(
        path.join(shim, "git"),
        `#!/bin/sh\n[ "$3" != rev-parse ] || exit 1\nexec ${shellQuote(realGit)} "$@"\n`,
        { mode: 0o755 },
      );
      t.after(setTestEnv({ PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}` }));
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
        const { root, repo } = gitFixture(t);
        const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        let cwd = repo;
        let corruptConfig: string;
        let swap: string[];
        if (layout === "linked") {
          const first = path.join(root, "first");
          const second = path.join(root, "second");
          cwd = path.join(root, "active");
          execFileSync(git, ["-C", repo, "config", "extensions.worktreeConfig", "true"]);
          execFileSync(git, ["-C", repo, "worktree", "add", "-qb", "first", first]);
          execFileSync(git, ["-C", repo, "worktree", "add", "-qb", "second", second]);
          const admin = execFileSync(git, ["-C", second, "rev-parse", "--absolute-git-dir"], {
            encoding: "utf8",
          }).trim();
          corruptConfig = path.join(admin, "config.worktree");
          symlinkSync(first, cwd, "dir");
          swap = [
            `/bin/rm ${shellQuote(cwd)}`,
            `/bin/ln -s ${shellQuote(second)} ${shellQuote(cwd)}`,
          ];
        } else {
          const second = path.join(root, "second");
          initGitRepo(second, "https://example.com/team/two.git");
          corruptConfig = path.join(repo, ".git", "config");
          swap = [
            `/bin/mv ${shellQuote(path.join(repo, ".git"))} ${shellQuote(path.join(root, "old.git"))}`,
            `/bin/mv ${shellQuote(path.join(second, ".git"))} ${shellQuote(path.join(repo, ".git"))}`,
          ];
        }
        const previous = await resolveSessionGitContext(cwd);
        assert.equal(previous.repoKey, originHash("example.com/team/one"));
        const shim = path.join(root, "bin");
        const arm = path.join(root, "armed");
        const stderr = path.join(root, "stderr");
        const backup = path.join(root, "good.conf");
        mkdirSync(shim);
        writeFileSync(arm, "");
        const command = probe === "branch" ? 'test "$3" = rev-parse' : 'test "$6" = --get-regexp';
        writeFileSync(
          path.join(shim, "git"),
          `#!/bin/sh
set -e
if ${command} && [ -f ${shellQuote(arm)} ]; then
  /bin/rm ${shellQuote(arm)}
  ${swap.join("\n  ")}
  if [ -f ${shellQuote(corruptConfig)} ]; then
    /bin/mv ${shellQuote(corruptConfig)} ${shellQuote(backup)}
  fi
  printf '[broken\\n' > ${shellQuote(corruptConfig)}
  exec ${shellQuote(git)} "$@" 2> ${shellQuote(stderr)}
fi
exec ${shellQuote(git)} "$@"
`,
          { mode: 0o755 },
        );
        t.after(setTestEnv({ PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}` }));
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

nodeTest("device project listings match only canonical origin, preserving disambiguation", () => {
  const repoKey = "a".repeat(64);
  const projectId = "b".repeat(64);
  const row = { cwd: "/checkout", model: "fixture", gitRepo: "backend", projectId };
  const peers = [
    { ...row, id: "abcdef01234", name: "wrong-origin", repoKey: "c".repeat(64) },
    { ...row, id: "abcdef01235", name: "right-origin", projectId: "d".repeat(64), repoKey },
    { ...row, id: "other-peer", name: "no-origin" },
  ] as const;
  const listings = [{ device: "desk", sessions: peers, now: 42 }];
  const filtered = formatDeviceListings(listings, "", { scope: "project", repoKey });
  assert.match(filtered, /right-origin@desk \(abcdef01235@desk\)/u);
  assert.doesNotMatch(filtered, /wrong-origin|no-origin/u);
  const noKey = formatDeviceListings(listings, "", { scope: "project" });
  assert.match(noKey, /0 of 3.*no Git origin identity/u);
  assert.doesNotMatch(noKey, /no Pi session is connected/u);
  const clone = { ...peers[1], id: "clone", cwd: "/different", projectId };
  assert.deepEqual(
    filterProjectSessions([...peers, clone], "abcdef01235").map(({ id }) => id),
    [...peers.map(({ id }) => id), "clone"],
  );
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

nodeTest(
  "trackedRequestPaths reads large ls-files output and surfaces ls-files failures",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = gitFixture(t);
    const files = Array.from(
      { length: 200 },
      (_, index) =>
        `src/tracked-inventory-file-with-a-long-name-${String(index).padStart(4, "0")}.ts`,
    );
    mkdirSync(path.join(repo, "src"));
    for (const file of files) {
      writeFileSync(path.join(repo, file), "export {};\n");
    }
    execFileSync("git", ["-C", repo, "add", "src"], { stdio: "ignore" });
    assert.deepEqual((await trackedRequestPaths(repo, files)).toSorted(), files.toSorted());

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = path.join(root, "git-ls-files-fail");
    mkdirSync(shim);
    writeFileSync(
      path.join(shim, "git"),
      `#!/bin/sh
for arg do
  [ "$arg" != ls-files ] || exit 1
done
exec ${shellQuote(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    const restoreEnv = setTestEnv({
      PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}`,
    });
    try {
      assert.deepEqual(await trackedRequestPaths(repo, ["src"]), []);
      await assert.rejects(
        trackedRequestPaths(repo, files.slice(0, 2)),
        /Failed to verify tracked request paths with git ls-files/u,
      );
    } finally {
      restoreEnv();
    }
  },
);

nodeTest("git lookups ignore inherited Git repository overrides", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-env-"));
  const previous = new Map(
    ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].map((key) => [key, process.env[key]]),
  );
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    initGitRepo(first, "https://example.com/team/first.git");
    initGitRepo(second, "https://example.com/team/second.git");
    writeFileSync(path.join(second, "second-only.ts"), "export {};\n");
    execFileSync("git", ["-C", second, "add", "second-only.ts"], { stdio: "ignore" });
    process.env["GIT_DIR"] = path.join(first, ".git");
    process.env["GIT_COMMON_DIR"] = path.join(first, ".git");
    process.env["GIT_WORK_TREE"] = first;

    assert.notEqual(await resolveSessionProjectId(first), await resolveSessionProjectId(second));
    assert.equal((await resolveSessionGitContext(second)).gitRepo, "second");
    assert.deepEqual(await trackedRequestPaths(second, ["second-only.ts"]), ["second-only.ts"]);
    assert.equal(await lookupRepositoryIdentity(first), originHash("example.com/team/first"));
    assert.equal(await lookupRepositoryIdentity(second), originHash("example.com/team/second"));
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

nodeTest("trackedRequestPaths preserves alternate Git index behavior", async (t) => {
  const { root, repo } = gitFixture(t);
  const alternateIndex = path.join(root, "alternate.index");
  const altEnv = { ...process.env, GIT_INDEX_FILE: alternateIndex };
  execFileSync("git", ["-C", repo, "read-tree", "HEAD"], { env: altEnv, stdio: "ignore" });
  writeFileSync(path.join(repo, "alt-only.ts"), "export {};\n");
  execFileSync("git", ["-C", repo, "add", "alt-only.ts"], { env: altEnv, stdio: "ignore" });
  const restoreEnv = setTestEnv({ GIT_INDEX_FILE: alternateIndex });
  try {
    assert.deepEqual(await trackedRequestPaths(repo, ["alt-only.ts"]), ["alt-only.ts"]);
  } finally {
    restoreEnv();
  }
});

nodeTest(
  "trackedRequestPaths keeps deleted files and symlinks to directories eligible",
  { skip: process.platform === "win32" },
  async (t) => {
    const { repo } = gitFixture(t);
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "tracked"), "tracked");
    writeFileSync(path.join(repo, "deleted"), "tracked");
    symlinkSync("src", path.join(repo, "link"), "dir");
    execFileSync("git", ["-C", repo, "add", "src", "deleted", "link"], { stdio: "ignore" });
    rmSync(path.join(repo, "deleted"));
    assert.deepEqual(await trackedRequestPaths(repo, ["deleted", "link"]), ["deleted", "link"]);

    rmSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src"), "now a file");
    assert.deepEqual(await trackedRequestPaths(repo, ["src/tracked"]), ["src/tracked"]);
  },
);

nodeTest(
  "resolveSessionProjectId runs Git outside the project checkout",
  { skip: process.platform === "win32" },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-cwd-"));
    const previousPath = process.env["PATH"];
    try {
      const fakeBin = path.join(root, "bin");
      const project = path.join(root, "untrusted-project");
      const capturedCwd = path.join(root, "cwd.txt");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(
        path.join(fakeBin, "git"),
        `#!/bin/sh
printf '%s' "$(pwd -P)" > ${shellQuote(capturedCwd)}
printf '%s\\n' ${shellQuote(path.join(root, "common.git"))}
`,
        { mode: 0o755 },
      );
      process.env["PATH"] = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;

      await resolveSessionProjectId(project);
      assert.equal(readFileSync(capturedCwd, "utf8"), path.dirname(process.execPath));
    } finally {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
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
        session("aaaaaaaa-1111", " Worker ", "/repo", "project-a"),
        session("bbbbbbbb-1111", "worker\t", "/other", "project-b"),
        session("cccccccc-1111", "solo", "/repo", "project-a"),
        session("dddddddd-1111", "", "/repo", "project-a"),
        session("eeeeeeee-1111", "  ", "/repo", "project-a"),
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
      peer("kid30000-1", " kid-unknown ", "/work/api", child),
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
    const footer = "**Other devices:** send and last use the targets above, which end in @device.";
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
