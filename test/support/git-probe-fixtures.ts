import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import { deferCleanup, removeTempDir, setTestEnv } from "./cleanup.ts";

export function currentGitPath(): string {
  return execFileSync("which", ["git"], { encoding: "utf8" }).trim();
}

const REAL_GIT = process.platform === "win32" ? "git" : currentGitPath();

export function realGitPath(): string {
  return REAL_GIT;
}

export function originHash(hostAndPath: string): string {
  return hash("sha256", hostAndPath, "hex");
}

export function makeGitTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  deferCleanup(t, () => removeTempDir(dir));
  return dir;
}

export function runRealGit(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(realGitPath(), ["-C", repo, ...args], {
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
  }).trim();
}

export function setGitOrigin(repo: string, origin: string): void {
  const existing = spawnSync(realGitPath(), ["-C", repo, "remote", "get-url", "origin"], {
    stdio: "ignore",
  });
  const action = existing.status === 0 ? "set-url" : "add";
  execFileSync(realGitPath(), ["-C", repo, "remote", action, "origin", origin], {
    stdio: "ignore",
  });
}

export interface InitGitRepoOptions {
  readonly branch?: string;
  readonly origin?: string;
  readonly commit?: boolean;
}

export function initGitRepo(repo: string, options: InitGitRepoOptions = {}): string {
  const { branch = "main", origin, commit = true } = options;
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "test\n");
  execFileSync(realGitPath(), ["init", "-q", "-b", branch, repo], { stdio: "ignore" });
  if (commit) {
    execFileSync(realGitPath(), ["-C", repo, "add", "."], { stdio: "ignore" });
    execFileSync(
      realGitPath(),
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
  }
  if (origin !== undefined) {
    execFileSync(realGitPath(), ["-C", repo, "remote", "add", "origin", origin], {
      stdio: "ignore",
    });
  }
  return repo;
}

export interface IsolatedGitFixtureOptions {
  readonly prefix?: string;
  readonly name?: string;
  readonly branch?: string;
  readonly origin?: string | null;
}

export function isolatedGitFixture(
  t: TestContext,
  options: IsolatedGitFixtureOptions = {},
): { readonly root: string; readonly repo: string } {
  const {
    prefix = "pi-intercom-git-",
    name = "repo",
    branch = "main",
    origin = "https://example.com/team/one.git",
  } = options;
  const root = makeGitTempDir(t, prefix);
  setTestEnv(t, {
    GIT_CONFIG: undefined,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: path.join(root, "xdg"),
  });
  const repo = path.join(root, name);
  initGitRepo(repo, {
    branch,
    ...(origin === null ? {} : { origin }),
  });
  return { root, repo };
}

export function prependGitShim(
  t: TestContext,
  root: string,
  script: string,
  prefix = "git-shim",
): string {
  const dir = mkdtempSync(path.join(root, `${prefix}-`));
  writeFileSync(path.join(dir, "git"), script, { mode: 0o755 });
  setTestEnv(t, {
    PATH: `${dir}${path.delimiter}${process.env["PATH"] ?? ""}`,
  });
  return dir;
}

/**
 * Wrap the currently active `git` binary on PATH to count calls and optionally
 * fail one invocation when `failOnce` exists (matching any subcommand when empty,
 * or `$3` when non-empty).
 */
export function installGitCounter(t: TestContext, root: string, failOnce?: string): () => number {
  const targetGit = currentGitPath();
  const logFile = path.join(root, "git-calls.log");
  const failure =
    failOnce === undefined
      ? ""
      : `if [ -f ${shellQuote(failOnce)} ]; then
  IFS= read -r command < ${shellQuote(failOnce)}
  if [ -z "$command" ] || [ "$command" = "$3" ]; then
    rm ${shellQuote(failOnce)}
    exit 128
  fi
fi\n`;
  prependGitShim(
    t,
    root,
    `#!/bin/sh\nprintf '1\\n' >> ${shellQuote(logFile)}\n${failure}exec ${shellQuote(targetGit)} "$@"\n`,
    "bin-git-count",
  );
  return () =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
}
