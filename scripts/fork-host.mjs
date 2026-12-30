import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasErrorCode, isRecord } from "../src/shared/unknown.ts";

/** Known short temp parent, or the supervisor-owned cell temp root inherited by matrix cells. */
export function tempRootParent() {
  if (
    process.env["COMPAT_REPORT_FILE"] !== undefined &&
    process.env["COMPAT_REPORT_FILE"] !== "" &&
    process.env["TMPDIR"] !== undefined &&
    process.env["TMPDIR"] !== ""
  ) {
    return process.env["TMPDIR"];
  }
  return process.platform === "android" || process.platform === "win32" ? tmpdir() : "/tmp";
}

function parseBuildInfo(/** @type {string} */ stdout) {
  try {
    /** @type {unknown} */
    const info = JSON.parse(stdout);
    if (
      isRecord(info) &&
      isRecord(info["package"]) &&
      info["package"]["name"] === "@earendil-works/pi-coding-agent" &&
      typeof info["package"]["path"] === "string" &&
      "fork" in info
    ) {
      const commit =
        isRecord(info["fork"]) &&
        typeof info["fork"]["commit"] === "string" &&
        info["fork"]["commit"] !== ""
          ? info["fork"]["commit"]
          : null;
      return { root: info["package"]["path"], commit };
    }
  } catch {
    // Official Pi or non-Pi binaries do not emit Fitch Pi's JSON --build-info payload.
  }
  return null;
}

function probeBuildInfo(
  /** @type {string} */ command,
  /** @type {string[]} */ args,
  /** @type {NodeJS.ProcessEnv} */ baseEnv,
  { allowMissing = false } = {},
) {
  const probeRoot = mkdtempSync(join(tempRootParent(), "pi-fork-probe-"));
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      env: {
        ...baseEnv,
        PI_CODING_AGENT_DIR: join(probeRoot, "agent"),
        PI_INTERCOM_RUNTIME_DIR: join(probeRoot, "ic"),
        PI_OFFLINE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error !== undefined && !(allowMissing && hasErrorCode(result.error, "ENOENT"))) {
      throw new Error(`Could not probe ${command} ${args.join(" ")}: ${result.error.message}`, {
        cause: result.error,
      });
    }
    return result.status === 0 ? parseBuildInfo(result.stdout) : null;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

function installedFork() {
  // npm prepends the project's official Pi binary. Discover Pi on the rest of PATH.
  const localBin = fileURLToPath(new URL("../node_modules/.bin", import.meta.url));
  const path = process.env["PATH"]
    ?.split(delimiter)
    .filter((directory) => resolve(directory) !== localBin)
    .join(delimiter);
  return probeBuildInfo(
    "pi",
    ["--build-info"],
    { ...sanitizedEnv(), PATH: path },
    {
      allowMissing: true,
    },
  );
}

function builtFork(/** @type {string} */ dir) {
  const workspacePackage = join(dir, "packages/coding-agent");
  const packageDir = existsSync(join(workspacePackage, "package.json")) ? workspacePackage : dir;
  if (!existsSync(join(packageDir, "package.json"))) {
    throw new Error(
      `Not a built pi-coding-agent package: ${dir}. Provide a built Fitch Pi checkout or package directory with --fork-dir or PI_FORK_DIR.`,
    );
  }
  const root = realpathSync(packageDir);
  const index = join(root, "dist/index.js");
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (
    !isRecord(manifest) ||
    manifest["name"] !== "@earendil-works/pi-coding-agent" ||
    typeof manifest["version"] !== "string" ||
    !isRecord(manifest["bin"]) ||
    typeof manifest["bin"]["pi"] !== "string" ||
    !existsSync(index)
  ) {
    throw new Error(`Not a built pi-coding-agent package: ${root}`);
  }
  const cliPath = join(root, manifest["bin"]["pi"]);
  if (!existsSync(cliPath)) {
    throw new Error(
      `Selected Fitch Pi package is missing its CLI at ${cliPath}. Build the package before selecting it.`,
    );
  }
  const cli = realpathSync(cliPath);
  // Official Pi rejects --build-info; Fitch Pi releases and built checkouts emit JSON build info.
  const buildInfo = probeBuildInfo(process.execPath, [cli, "--build-info"], sanitizedEnv());
  if (buildInfo === null) {
    throw new Error(`Selected package is not a Fitch Pi build (--build-info failed): ${root}`);
  }
  return { root, index, cli, version: manifest["version"], commit: buildInfo.commit };
}

function resolveForkTarget(/** @type {string | undefined} */ forkDir) {
  if (forkDir === "") {
    throw new Error("--fork-dir must be a non-empty path.");
  }
  if (forkDir !== undefined) {
    return { dir: forkDir, installedCommit: null };
  }
  const installed = installedFork();
  if (installed === null) {
    throw new Error("No Fitch Pi package found through `pi --build-info`.");
  }
  return { dir: installed.root, installedCommit: installed.commit };
}

export function resolveFork(/** @type {string | undefined} */ forkDir) {
  const { dir, installedCommit } = resolveForkTarget(forkDir ?? process.env["PI_FORK_DIR"]);
  const target = builtFork(dir);
  return { ...target, commit: target.commit ?? installedCommit };
}

const STRIPPED_ENV_KEYS = new Set([
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_RESTART_SOCKET",
  "PI_RESTART_HANDOFF",
  "PI_PACKAGE_DIR",
  "PI_WORKING_SESSION_LAUNCH",
  "PI_WORKING_SESSION_WORKER",
  "PI_WORKING_SESSION_SOCKET",
  "PI_WORKING_SESSION_EXIT_PATH",
  "PI_MANAGED_CLI",
  "PI_MANAGED_PROTOCOL",
  "PI_MANAGED_INVOCATION",
  "PI_MANAGED_WORKER",
]);

function isProviderAuthKey(/** @type {string} */ key) {
  return key.endsWith("_API_KEY") || key === "ANTHROPIC_AUTH_TOKEN" || key === "HF_TOKEN";
}

function isScopedPiEnvKey(/** @type {string} */ key) {
  return (
    key.startsWith("PI_SUBAGENT_") ||
    key.startsWith("PI_INTERCOM_") ||
    key.startsWith("PI_ROAM_") ||
    STRIPPED_ENV_KEYS.has(key)
  );
}

export function sanitizedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (isScopedPiEnvKey(key) || isProviderAuthKey(key)) {
      delete env[key];
    }
  }
  return env;
}

export function providerAuthEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && isProviderAuthKey(key) && !isScopedPiEnvKey(key)) {
      env[key] = value;
    }
  }
  return env;
}
