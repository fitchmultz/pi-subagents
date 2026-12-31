import { execFile, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";
import { configuredOriginKey, originKey } from "./lead-signals.ts";

export const GIT_QUERY_TIMEOUT_MS = 2_000;

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  delete env["GIT_DIR"];
  delete env["GIT_COMMON_DIR"];
  delete env["GIT_WORK_TREE"];
  // Legacy GIT_CONFIG overrides only `git config`, not this checkout's actual config.
  delete env["GIT_CONFIG"];
  return env;
}

interface GitOutput {
  readonly kind: "ok" | "none" | "timeout" | "error";
  readonly lines: readonly string[];
}

const GIT_OUTPUT_BYTES = 4096;

function missingGitPath(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
}

export async function gitEntry(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if (missingGitPath(error)) {
      return undefined;
    }
    throw error;
  }
}

function gitFileStamp({ dev, ino, mtimeNs, ctimeNs, size }: BigIntStats): string {
  return `${dev}:${ino}:${mtimeNs}:${ctimeNs}:${size}`;
}

export async function gitFile(
  file: string,
): Promise<{ content: string; stamp: string } | undefined> {
  try {
    const entry = await lstat(file, { bigint: true });
    if (!entry.isFile() || entry.size > BigInt(GIT_OUTPUT_BYTES)) {
      throw new Error("Unsupported Git metadata file");
    }
    return { content: await readFile(file, "utf8"), stamp: gitFileStamp(entry) };
  } catch (error) {
    if (missingGitPath(error)) {
      return undefined;
    }
    throw error;
  }
}

export async function gitConfigStamp(file: string): Promise<string | undefined> {
  try {
    return gitFileStamp(await stat(file, { bigint: true }));
  } catch (error) {
    return missingGitPath(error) ? "missing" : undefined;
  }
}

function gitNoResult(command: string | undefined, code: unknown, stderr: string): boolean {
  switch (command ?? "") {
    case "config":
      return code === 1 && stderr === "";
    case "symbolic-ref":
      return code === 1;
    case "rev-parse":
      return (
        code === 128 &&
        (stderr.startsWith("fatal: not a git repository") ||
          stderr.startsWith("fatal: gitfile does not point to a valid repository") ||
          (stderr.startsWith("fatal: cannot change to ") &&
            (stderr.includes(": No such file or directory") ||
              stderr.includes(": Not a directory"))))
      );
    default:
      return false;
  }
}

function gitOutput(
  command: string | undefined,
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
): GitOutput {
  if (error?.killed === true || typeof error?.signal === "string") {
    return { kind: "timeout", lines: [] };
  }
  if (stdout.includes("\0")) {
    return { kind: "error", lines: [] };
  }
  const stripped = stdout.replace(/\r?\n$/, "");
  const lines = stripped === "" ? [] : stripped.split(/\r?\n/);
  if (error === null) {
    return { kind: lines.length === 0 ? "none" : "ok", lines };
  }
  return { kind: gitNoResult(command, error.code, stderr) ? "none" : "error", lines };
}

function execGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  maxBuffer?: number,
  env = sanitizedGitEnv(),
): Promise<{ error: ExecFileException | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        cwd: path.dirname(process.execPath),
        encoding: "utf8",
        env,
        ...(maxBuffer === undefined ? {} : { maxBuffer }),
        timeout: GIT_QUERY_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
  });
}

export async function runGitLines(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
  maxBuffer = GIT_OUTPUT_BYTES,
): Promise<GitOutput> {
  const { error, stdout, stderr } = await execGit(cwd, args, signal, maxBuffer);
  return gitOutput(args[0], error, stdout, stderr);
}

const INCLUDE_KEY = "include(\\.path|if\\..*\\.path)";
export const ORIGIN_URL_KEY = "remote.origin.url";

export type GitConfigRecord = Readonly<{ file: string | undefined; key: string; value: string }>;

function gitConfigRecords(stdout: string): GitConfigRecord[] | undefined {
  const fields = stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    return;
  }
  const records: GitConfigRecord[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const origin = fields[i] ?? "";
    const record = fields[i + 1] ?? "";
    const separator = record.indexOf("\n");
    records.push({
      file: origin.startsWith("file:") ? origin.slice(5) : undefined,
      key: separator < 0 ? record : record.slice(0, separator),
      value: separator < 0 ? "" : record.slice(separator + 1),
    });
  }
  return records;
}

async function originConfig(cwd: string, signal?: AbortSignal) {
  const pattern = `^(remote\\.origin\\.url|${INCLUDE_KEY})$`;
  const { error, stdout, stderr } = await execGit(
    cwd,
    ["config", "--null", "--show-origin", "--get-regexp", pattern],
    signal,
  );
  if (error !== null) {
    return gitNoResult("config", error.code, stderr) ? [] : undefined;
  }
  return gitConfigRecords(stdout);
}

export async function includedConfig(
  cwd: string,
  signal?: AbortSignal,
): Promise<GitConfigRecord[] | undefined> {
  const { error, stdout } = await execGit(
    cwd,
    ["config", "--null", "--show-origin", "--type=path", "--get-regexp", `^${INCLUDE_KEY}$`],
    signal,
  );
  return error === null ? gitConfigRecords(stdout) : undefined;
}

const CONFIG_VARS = ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"] as const;

async function legacyConfigRoot(cwd: string, name: string, signal?: AbortSignal) {
  const { error, stdout, stderr } = await execGit(cwd, ["var", name], signal, GIT_OUTPUT_BYTES);
  if (error?.code === 1 && stdout === "" && stderr === "") {
    return [];
  }
  if (error !== null || !stdout.endsWith("\n") || stdout.includes("\0")) {
    return;
  }
  // Older Git prints one path per line. These variables have at most one system
  // and two global paths; an unexpectedly split path cannot be used as evidence.
  const files = stdout.slice(0, -1).split("\n");
  return files.length <= (name === "GIT_CONFIG_GLOBAL" ? 2 : 1) ? files.filter(Boolean) : undefined;
}

export async function gitConfigRoots(
  cwd: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const { error, stdout, stderr } = await execGit(
    cwd,
    ["var", "-z", ...CONFIG_VARS],
    signal,
    GIT_OUTPUT_BYTES,
  );
  if (error?.code === 129 && stderr.startsWith("usage: git var ")) {
    // For Git versions that support the variables but not the combined NUL query.
    const [system, global] = await Promise.all([
      legacyConfigRoot(cwd, CONFIG_VARS[0], signal),
      legacyConfigRoot(cwd, CONFIG_VARS[1], signal),
    ]);
    return system !== undefined && global !== undefined ? [...system, ...global] : undefined;
  }
  if (error !== null) {
    return;
  }
  if (stdout === "") {
    return [];
  }
  const entries = stdout.split("\0");
  if (entries.pop() !== "") {
    return;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const separator = entry.indexOf("\n");
    const name = entry.slice(0, separator);
    if (separator < 0 || (name !== CONFIG_VARS[0] && name !== CONFIG_VARS[1])) {
      return;
    }
    const file = entry.slice(separator + 1);
    if (file !== "") {
      files.push(file);
    }
  }
  return files;
}

export function gitValue(result: GitOutput): string | undefined {
  if (result.kind !== "ok" || result.lines.length !== 1) {
    return undefined;
  }
  const value = result.lines[0]?.trim();
  return value !== undefined && value !== "" ? value : undefined;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return gitValue(await runGitLines(cwd, args, signal));
}

export async function repositoryIdentity(
  cwd: string,
  signal?: AbortSignal,
): Promise<{
  readonly key: string | undefined;
  readonly settled: boolean;
  readonly records: readonly GitConfigRecord[] | undefined;
}> {
  const records = await originConfig(cwd, signal);
  let raw: string | undefined;
  for (const { key, value } of records ?? []) {
    if (key === ORIGIN_URL_KEY) {
      // An explicit empty value resets the whole fetch URL list.
      raw = value === "" ? undefined : (raw ?? value);
    }
  }
  if (raw === undefined) {
    return { key: undefined, settled: records !== undefined, records };
  }
  const key = configuredOriginKey(raw);
  if (key !== undefined) {
    return { key, settled: true, records };
  }
  // Expand the selected record, not the origin list: older Git uses the
  // pre-reset URL. Keep the value in the child environment, never in argv.
  const query = `pi-intercom-origin-${randomUUID()}`;
  const env = sanitizedGitEnv();
  env["PI_INTERCOM_GIT_URL"] = raw;
  const { error, stdout, stderr } = await execGit(
    cwd,
    [`--config-env=remote.${query}.url=PI_INTERCOM_GIT_URL`, "ls-remote", "--get-url", "--", query],
    signal,
    GIT_OUTPUT_BYTES,
    env,
  );
  const result = gitOutput("ls-remote", error, stdout, stderr);
  const origin = gitValue(result);
  return {
    key: origin === undefined ? undefined : originKey(origin),
    settled: result.kind === "ok" || result.kind === "none",
    records,
  };
}
