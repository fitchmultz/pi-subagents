import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import {
  lookupRepositoryIdentity,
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

nodeTest("lookupRepositoryIdentity resolves linked worktree and submodule origins", async (t) => {
  const root = makeGitTempDir(t, "pi-intercom-identity-");
  const repo = initGitRepo(path.join(root, "repo"), {
    origin: "https://example.com/team/one.git",
  });
  const child = initGitRepo(path.join(root, "child"), {
    origin: "https://github.com/demo/child.git",
  });
  const worktree = path.join(root, "worktree");
  runRealGit(repo, ["worktree", "add", "-q", "-b", "feat", worktree]);
  runRealGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "sub"]);
  runRealGit(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "submodule",
  ]);
  runRealGit(path.join(repo, "sub"), [
    "remote",
    "set-url",
    "origin",
    "https://github.com/demo/child.git",
  ]);

  const repoKey = await lookupRepositoryIdentity(repo);
  assert.equal(repoKey, originHash("example.com/team/one"));
  assert.equal(await lookupRepositoryIdentity(worktree), repoKey);
  const childKey = await lookupRepositoryIdentity(path.join(repo, "sub"));
  assert.equal(childKey, originHash("github.com/demo/child"));
  assert.notEqual(childKey, repoKey);

  assert.deepEqual(await trackedRequestPaths(repo, ["sub"]), ["sub"]);
  runRealGit(repo, ["submodule", "deinit", "-f", "--", "sub"]);
  mkdirSync(path.join(repo, "empty"));
  assert.deepEqual(await trackedRequestPaths(repo, ["sub", "empty"]), ["sub"]);

  setGitOrigin(repo, "https://example.com/team/two.git");
  assert.equal(await lookupRepositoryIdentity(worktree), originHash("example.com/team/two"));
  assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/two"));
});

nodeTest(
  "lookupRepositoryIdentity normalizes URLs and handles missing or non-repository origins",
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));

    const expectedIdentities: readonly (readonly [string, string])[] = [
      ["https://github.com/Demo/Core.git", "github.com/demo/core"],
      ["https://github.com/demo/core", "github.com/demo/core"],
      ["git@github.com:demo/core", "github.com/demo/core"],
      ["git@github.com-work:Demo/Core.git", "github.com/demo/core"],
      ["ssh://git@github.com-personal:22/Demo/Core.git", "github.com/demo/core"],
      ["ssh://git@github.com/Demo/Core.git", "github.com/demo/core"],
      ["ssh://git@GITHUB.COM:22/Demo/Core.git", "github.com/demo/core"],
      ["ssh://git@SSH.GITHUB.COM:443/Demo/Core.git", "github.com/demo/core"],
      ["git://github.com:9418/Demo/Core.git", "github.com/demo/core"],
      ["helper::git@github.com-work:Demo/Core.git", "github.com/demo/core"],
      ["ssh://git@github.com:2222/Demo/Core.git", "github.com:2222/Demo/Core"],
      ["ssh://git@ssh.github.com:2222/Demo/Core.git", "ssh.github.com:2222/Demo/Core"],
      ["https://ssh.github.com:443/Demo/Core.git", "ssh.github.com/Demo/Core"],
      ["ssh://git@example.com:443/Demo/Core.git", "example.com:443/Demo/Core"],
      ["git@github.com-evil.com:Demo/Core.git", "github.com-evil.com/Demo/Core"],
      ["https://git.workos.cloud/org/repo.git", "git.workos.cloud/org/repo"],
      ["alto::<binding>::https://git.workos.cloud/org/repo.git", "git.workos.cloud/org/repo"],
      ["helper::one::two::ssh://git@git.workos.cloud/org/repo.git", "git.workos.cloud/org/repo"],
      ["helper::git@git.workos.cloud:org/repo.git", "git.workos.cloud/org/repo"],
      ["git@git.workos.cloud:/org/repo.git", "git.workos.cloud/org/repo"],
      ["helper::git@git.workos.cloud:/org/repo.git", "git.workos.cloud/org/repo"],
    ];
    for (const [origin, canonical] of expectedIdentities) {
      setGitOrigin(repo, origin);
      assert.equal(await lookupRepositoryIdentity(repo), originHash(canonical), origin);
    }

    setGitOrigin(repo, "https://github.com/demo/other.git");
    assert.notEqual(await lookupRepositoryIdentity(repo), originHash("github.com/demo/core"));

    const noOrigin = initGitRepo(path.join(root, "no-origin"));
    assert.equal(await lookupRepositoryIdentity(noOrigin), undefined);
    for (const ignored of [
      path.join(root, "local-repo"),
      "file:///tmp/example.git",
      "helper::file:///tmp/example.git",
      "helper::/tmp/example.git",
      "C:/Users/dev/example.git",
      "helper::C:/Users/dev/example.git",
    ]) {
      setGitOrigin(noOrigin, ignored);
      assert.equal(await lookupRepositoryIdentity(noOrigin), undefined, ignored);
    }

    const unrelated = path.join(root, "unrelated");
    mkdirSync(unrelated);
    assert.equal(await lookupRepositoryIdentity(unrelated), undefined);
  },
);

nodeTest(
  "lookupRepositoryIdentity resolves relative and symlink-relative cwd paths from the caller",
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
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
    const { root, repo } = isolatedGitFixture(t);
    const baseline = originHash("example.com/team/one");
    assert.equal(await lookupRepositoryIdentity(repo), baseline);
    const globalConfig = path.join(root, "global.gitconfig");
    const includedConfig = path.join(root, "included.gitconfig");
    writeFileSync(includedConfig, "");
    writeFileSync(globalConfig, "");
    execFileSync(
      realGitPath(),
      ["config", "--file", globalConfig, "include.path", includedConfig],
      {
        stdio: "ignore",
      },
    );
    setTestEnv(t, { GIT_CONFIG_GLOBAL: globalConfig });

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
    setGitOrigin(repo, "local-alias/one.git");
    writeFileSync(globalConfig, '[url "https://example.net/other/"]\n  insteadOf = local-alias/\n');
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.net/other/one"));
  },
);

nodeTest(
  "repository identity keeps the first fetch URL with a large mirrored origin",
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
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
    runRealGit(repo, ["config", "include.path", mirrors]);
    const values = execFileSync(realGitPath(), [
      "-C",
      repo,
      "config",
      "--null",
      "--get-all",
      "remote.origin.url",
    ]);
    assert.ok(values.byteLength > 4_096);
    assert.equal(
      runRealGit(repo, ["remote", "get-url", "origin"]),
      "https://example.com/team/one.git",
    );
    const expected = originHash("example.com/team/one");
    assert.equal(await lookupRepositoryIdentity(repo), expected);
    assert.equal((await resolveSessionGitContext(repo)).repoKey, expected);
  },
);

nodeTest(
  "uses the first fetch URL after a reset and resolves SCP-like shorthand in Git",
  async (t) => {
    const { repo } = isolatedGitFixture(t);
    runRealGit(repo, ["config", "--add", "remote.origin.url", ""]);
    runRealGit(repo, ["config", "--add", "remote.origin.url", "work:team/repo.git"]);
    runRealGit(repo, [
      "config",
      "--add",
      "remote.origin.url",
      "https://mirror.example/team/repo.git",
    ]);
    for (const host of ["one.example", "two.example"]) {
      const key = `url.https://${host}/.insteadOf`;
      runRealGit(repo, ["config", key, "work:"]);
      assert.equal(await lookupRepositoryIdentity(repo), originHash(`${host}/team/repo`));
      runRealGit(repo, ["config", "--unset", key]);
    }
    assert.equal(await lookupRepositoryIdentity(repo), originHash("work/team/repo"));

    runRealGit(repo, ["config", "--add", "remote.origin.url", ""]);
    runRealGit(repo, ["config", "url.https://unconfigured.example/.insteadOf", "origin"]);
    assert.equal(await lookupRepositoryIdentity(repo), undefined);

    runRealGit(repo, [
      "config",
      "--add",
      "remote.origin.url",
      "https://canonical.example/team/repo.git",
    ]);
    runRealGit(repo, [
      "config",
      "url.https://transport.example/.insteadOf",
      "https://canonical.example/",
    ]);
    assert.equal(await lookupRepositoryIdentity(repo), originHash("canonical.example/team/repo"));
  },
);

nodeTest(
  "asks Git to expand the selected fetch record without putting its value in argv",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const realGit = realGitPath();
    const value = "work:team/private-repo.git";
    runRealGit(repo, ["config", "url.https://selected.example/.insteadOf", "work:"]);
    const config = path.join(repo, ".git", "config");
    const original = path.join(root, "original.conf");
    writeFileSync(original, readFileSync(config));
    runRealGit(repo, ["config", "--add", "remote.origin.url", ""]);
    runRealGit(repo, ["config", "--add", "remote.origin.url", value]);
    const argv = path.join(root, "argv");
    // Put the original fetch URL back just as Git is asked to expand the
    // selected record. Older Git similarly sees that URL first after a reset.
    prependGitShim(
      t,
      root,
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
    );
    const expanded = await lookupRepositoryIdentity(repo);
    assert.equal(
      runRealGit(repo, ["ls-remote", "--get-url", "--", "origin"]),
      "https://example.com/team/one.git",
    );
    assert.doesNotMatch(readFileSync(argv, "utf8"), /work:team\/private-repo\.git/u);
    assert.equal(expanded, originHash("selected.example/team/private-repo"));
  },
);

nodeTest("expands helper shorthand without rewriting qualified helper identity", async (t) => {
  const { repo } = isolatedGitFixture(t);
  const raw = "helper::work:team/repo.git";
  runRealGit(repo, ["config", "remote.origin.url", raw]);
  for (const host of ["first.example", "second.example"]) {
    const key = `url.https://${host}/.insteadOf`;
    runRealGit(repo, ["config", key, "helper::work:"]);
    assert.equal(
      runRealGit(repo, ["ls-remote", "--get-url", "--", "origin"]),
      `https://${host}/team/repo.git`,
    );
    assert.equal(await lookupRepositoryIdentity(repo), originHash(`${host}/team/repo`));
    runRealGit(repo, ["config", "--unset", key]);
  }
  assert.equal(await lookupRepositoryIdentity(repo), originHash("work/team/repo"));
  for (const [origin, identity] of [
    ["helper::git@git.example:team/repo.git", "git.example/team/repo"],
    ["helper::ssh://git@[2001:db8::a:2]/team/repo.git", "[2001:db8::a:2]/team/repo"],
  ] as const) {
    runRealGit(repo, ["config", "remote.origin.url", origin]);
    const replacement = "https://transport.example/other.git";
    const key = `url.${replacement}.insteadOf`;
    runRealGit(repo, ["config", key, origin]);
    assert.equal(runRealGit(repo, ["ls-remote", "--get-url", "--", "origin"]), replacement);
    assert.equal(await lookupRepositoryIdentity(repo), originHash(identity));
    runRealGit(repo, ["config", "--unset", key]);
  }
});

nodeTest(
  "lookupRepositoryIdentity honors local, env, global, XDG, and system Git configs",
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const localInclude = path.join(root, "local-included.gitconfig");
    const standaloneGitConfig = path.join(root, "standalone.gitconfig");
    writeFileSync(localInclude, "");
    writeFileSync(standaloneGitConfig, "[user]\n  name = Standalone\n");
    runRealGit(repo, ["remote", "remove", "origin"]);
    runRealGit(repo, ["config", "--local", "include.path", localInclude]);
    setGitOrigin(repo, "https://example.com/team/one.git");

    // 1. Local includes work despite legacy GIT_CONFIG, and stop applying once unset.
    setTestEnv(t, { GIT_CONFIG: standaloneGitConfig });
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
    writeFileSync(
      localInclude,
      '[remote "origin"]\n  url = https://example.dev/local-rewrite/one.git\n',
    );
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.dev/local-rewrite/one"));
    delete process.env["GIT_CONFIG"];
    runRealGit(repo, ["config", "--local", "--unset", "include.path"]);
    const withoutInclude = await lookupRepositoryIdentity(repo);
    assert.equal(withoutInclude, originHash("example.com/team/one"));
    writeFileSync(
      localInclude,
      '[remote "origin"]\n  url = https://example.dev/removed-two/one.git\n',
    );
    assert.equal(await lookupRepositoryIdentity(repo), withoutInclude);

    // 2. Command-line includes from GIT_CONFIG_COUNT.
    const envInclude = path.join(root, "env-included.gitconfig");
    writeFileSync(envInclude, "");
    setTestEnv(t, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "include.path",
      GIT_CONFIG_VALUE_0: envInclude,
    });
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
    runRealGit(repo, ["remote", "remove", "origin"]);
    writeFileSync(
      envInclude,
      '[remote "origin"]\n  url = https://example.test/env-rewrite/one.git\n',
    );
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.test/env-rewrite/one"));

    // 3. ~/.gitconfig and XDG_CONFIG_HOME global configs.
    const home = path.join(root, "home");
    const xdgConfigHome = path.join(root, "xdg-config");
    const homeConfig = path.join(home, ".gitconfig");
    const xdgConfig = path.join(xdgConfigHome, "git", "config");
    mkdirSync(path.dirname(xdgConfig), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(
      homeConfig,
      '[remote "origin"]\n  url = https://example.com/home-rewrite/one.git\n',
    );
    writeFileSync(xdgConfig, "");
    setTestEnv(t, {
      GIT_CONFIG_COUNT: undefined,
      GIT_CONFIG_KEY_0: undefined,
      GIT_CONFIG_VALUE_0: undefined,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfigHome,
      GIT_CONFIG_GLOBAL: undefined,
    });
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/home-rewrite/one"));
    writeFileSync(homeConfig, "");
    writeFileSync(
      xdgConfig,
      '[remote "origin"]\n  url = https://example.com/xdg-rewrite/one.git\n',
    );
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/xdg-rewrite/one"));
    writeFileSync(xdgConfig, "");

    // 4. GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM.
    const systemConfig = path.join(root, "system.gitconfig");
    writeFileSync(
      systemConfig,
      '[remote "origin"]\n  url = https://example.edu/system-rewrite/one.git\n',
    );
    setTestEnv(t, {
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_NOSYSTEM: undefined,
    });
    assert.equal(
      await lookupRepositoryIdentity(repo),
      originHash("example.edu/system-rewrite/one"),
    );
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    assert.equal(await lookupRepositoryIdentity(repo), undefined);
  },
);

nodeTest(
  "lookupRepositoryIdentity follows Git from the current PATH",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const realGit = realGitPath();
    const systemA = path.join(root, "system-a.gitconfig");
    const systemB = path.join(root, "system-b.gitconfig");
    runRealGit(repo, ["remote", "remove", "origin"]);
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
    setTestEnv(t, {
      PATH: shimA,
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_NOSYSTEM: undefined,
    });
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.com/team/one"));
    process.env["PATH"] = shimB;
    assert.equal(await lookupRepositoryIdentity(repo), originHash("example.dev/second-git/one"));
  },
);

nodeTest("git lookups ignore inherited Git repository overrides", async (t) => {
  const root = makeGitTempDir(t, "pi-intercom-git-env-");
  const first = initGitRepo(path.join(root, "first"), {
    origin: "https://example.com/team/first.git",
  });
  const second = initGitRepo(path.join(root, "second"), {
    origin: "https://example.com/team/second.git",
  });
  writeFileSync(path.join(second, "second-only.ts"), "export {};\n");
  runRealGit(second, ["add", "second-only.ts"]);
  setTestEnv(t, {
    GIT_DIR: path.join(first, ".git"),
    GIT_COMMON_DIR: path.join(first, ".git"),
    GIT_WORK_TREE: first,
  });

  assert.notEqual(await resolveSessionProjectId(first), await resolveSessionProjectId(second));
  assert.equal((await resolveSessionGitContext(second)).gitRepo, "second");
  assert.deepEqual(await trackedRequestPaths(second, ["second-only.ts"]), ["second-only.ts"]);
  assert.equal(await lookupRepositoryIdentity(first), originHash("example.com/team/first"));
  assert.equal(await lookupRepositoryIdentity(second), originHash("example.com/team/second"));
});

nodeTest(
  "resolveSessionProjectId runs Git outside the project checkout",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = makeGitTempDir(t, "pi-intercom-git-cwd-");
    const project = path.join(root, "untrusted-project");
    const capturedCwd = path.join(root, "cwd.txt");
    mkdirSync(project, { recursive: true });
    prependGitShim(
      t,
      root,
      `#!/bin/sh
printf '%s' "$(pwd -P)" > ${shellQuote(capturedCwd)}
printf '%s\\n' ${shellQuote(path.join(root, "common.git"))}
`,
    );

    await resolveSessionProjectId(project);
    assert.equal(readFileSync(capturedCwd, "utf8"), path.dirname(process.execPath));
  },
);

nodeTest("path verification rediscovers nested repositories under an unchanged cwd", async (t) => {
  const root = makeGitTempDir(t, "pi-tracked-");
  const nested = path.join(root, "nested");
  mkdirSync(nested);
  writeFileSync(path.join(nested, "mod.ts"), "export {};");
  const init = (cwd: string) => {
    execFileSync(realGitPath(), ["init", "-q", cwd], { stdio: "ignore" });
    runRealGit(cwd, ["add", "."]);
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
    const root = makeGitTempDir(t, "pi-worktree-");
    const tree = path.join(root, "work");
    mkdirSync(tree);
    runRealGit(root, ["init", "-q"]);
    runRealGit(root, ["config", "core.worktree", tree]);
    writeFileSync(path.join(tree, "mod.ts"), "export {};");
    runRealGit(root, ["add", "mod.ts"]);
    assert.deepEqual(await trackedRequestPaths(tree, ["mod.ts"]), ["mod.ts"]);
  },
);

nodeTest(
  "trackedRequestPaths reads large ls-files output and surfaces ls-files failures",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, repo } = isolatedGitFixture(t);
    const files = Array.from(
      { length: 200 },
      (_, index) =>
        `src/tracked-inventory-file-with-a-long-name-${String(index).padStart(4, "0")}.ts`,
    );
    mkdirSync(path.join(repo, "src"));
    for (const file of files) {
      writeFileSync(path.join(repo, file), "export {};\n");
    }
    runRealGit(repo, ["add", "src"]);
    assert.deepEqual((await trackedRequestPaths(repo, files)).toSorted(), files.toSorted());

    const realGit = realGitPath();
    prependGitShim(
      t,
      root,
      `#!/bin/sh
for arg do
  [ "$arg" != ls-files ] || exit 1
done
exec ${shellQuote(realGit)} "$@"
`,
    );
    assert.deepEqual(await trackedRequestPaths(repo, ["src"]), []);
    await assert.rejects(
      trackedRequestPaths(repo, files.slice(0, 2)),
      /Failed to verify tracked request paths with git ls-files/u,
    );
  },
);

nodeTest("trackedRequestPaths preserves alternate Git index behavior", async (t) => {
  const { root, repo } = isolatedGitFixture(t);
  const alternateIndex = path.join(root, "alternate.index");
  const altEnv = { ...process.env, GIT_INDEX_FILE: alternateIndex };
  runRealGit(repo, ["read-tree", "HEAD"], altEnv);
  writeFileSync(path.join(repo, "alt-only.ts"), "export {};\n");
  runRealGit(repo, ["add", "alt-only.ts"], altEnv);
  setTestEnv(t, { GIT_INDEX_FILE: alternateIndex });
  assert.deepEqual(await trackedRequestPaths(repo, ["alt-only.ts"]), ["alt-only.ts"]);
});

nodeTest(
  "trackedRequestPaths keeps deleted files and symlinks to directories eligible",
  { skip: process.platform === "win32" },
  async (t) => {
    const { repo } = isolatedGitFixture(t);
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "tracked"), "tracked");
    writeFileSync(path.join(repo, "deleted"), "tracked");
    symlinkSync("src", path.join(repo, "link"), "dir");
    runRealGit(repo, ["add", "src", "deleted", "link"]);
    rmSync(path.join(repo, "deleted"));
    assert.deepEqual(await trackedRequestPaths(repo, ["deleted", "link"]), ["deleted", "link"]);

    rmSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src"), "now a file");
    assert.deepEqual(await trackedRequestPaths(repo, ["src/tracked"]), ["src/tracked"]);
  },
);
