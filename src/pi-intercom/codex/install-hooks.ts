import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { acquireSpawnClaim } from "../broker/spawn-claim.ts";
import { errorMessage, isRecord, isUnknownArray } from "../validation.ts";
import { type CodexRequest, defaultCodexHome, withCodexAppServer } from "./app-server.ts";
import {
  hookObjects,
  intercomHooks,
  isPiIntercomCodexHookCommand,
  isTrustedHook,
} from "./hook-state.ts";
export { hasTrustedSteeringHooks } from "./hook-state.ts";

const CONTEXT_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]);
const INSTALL_LOCK_TIMEOUT_MS = 15_000;
const EVENTS = [
  ...CONTEXT_EVENTS,
  "PreModelRequest",
  "PostModelRequest",
  "Stop",
  "Interrupt",
  "SessionEnd",
];

type JsonObject = Readonly<Record<string, unknown>>;
interface HookOptions {
  readonly codexHome?: string | undefined;
  readonly codexExe?: string | undefined;
  readonly hookCommand?: string | undefined;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function defaultHookCommand(): string {
  return `${quote(process.execPath)} ${quote(join(import.meta.dirname, "hook-cli.js"))}`;
}

function syncParentDirectory(filePath: string): void {
  if (constants.O_DIRECTORY > 0) {
    const fd = openSync(dirname(filePath), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

function writeFileAtomically(
  filePath: string,
  data: string | Buffer,
  mode: number,
  onRenamed?: () => void,
): void {
  const tmp = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    writeFileSync(fd, data);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, filePath);
    renamed = true;
    onRenamed?.();
    syncParentDirectory(filePath);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup errors if temp file was never created or already removed.
      }
    }
  }
}

function tryLstat(filePath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function splitLinkTarget(linkTarget: string): {
  readonly root: string | undefined;
  readonly segments: readonly string[];
} {
  const separator = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  if (!isAbsolute(linkTarget)) {
    return { root: undefined, segments: linkTarget.split(separator) };
  }
  const { root } = parse(linkTarget);
  return { root, segments: linkTarget.slice(root.length).split(separator) };
}

function resolveDanglingTarget(filePath: string): string {
  let cur = realpathSync(dirname(filePath));
  const queue: string[] = [basename(filePath)];
  let hops = 0;
  let missing = false;
  while (queue.length > 0) {
    const part = queue.shift();
    if (part === undefined || part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (missing) {
        const error: NodeJS.ErrnoException = new Error(
          `ENOENT: no such file or directory, open '${filePath}'`,
        );
        error.code = "ENOENT";
        throw error;
      }
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    const stat = missing ? undefined : tryLstat(next);
    if (stat === undefined) {
      missing = true;
      cur = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > 40) {
        throw new Error(`Too many levels of symbolic links: ${filePath}`);
      }
      const { root, segments } = splitLinkTarget(readlinkSync(next));
      if (root !== undefined) {
        cur = root;
      }
      queue.unshift(...segments);
      continue;
    }
    cur = next;
  }
  return cur;
}

function resolveWriteTarget(filePath: string): string {
  if (tryLstat(filePath)?.isSymbolicLink() !== true) {
    return filePath;
  }
  try {
    return realpathSync(filePath);
  } catch (error) {
    if (!isRecord(error) || error["code"] !== "ENOENT") {
      throw error;
    }
  }
  return resolveDanglingTarget(filePath);
}

function snapshot(filePath: string): {
  original: string | undefined;
  mode: number;
  targetPath: string;
  restore: () => void;
} {
  const targetPath = resolveWriteTarget(filePath);
  try {
    const bytes = readFileSync(targetPath);
    const { atimeMs, mtimeMs, mode } = statSync(targetPath);
    const fileMode = mode & 0o777;
    return {
      original: bytes.toString("utf8"),
      mode: fileMode,
      targetPath,
      restore: () => {
        writeFileAtomically(targetPath, bytes, fileMode);
        utimesSync(targetPath, atimeMs / 1000, mtimeMs / 1000);
      },
    };
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return {
        original: undefined,
        mode: 0o600,
        targetPath,
        restore: () => rmSync(targetPath, { force: true }),
      };
    }
    throw error;
  }
}

function isIntercom(hook: JsonObject, command?: string): boolean {
  return hook["type"] === "command" && isPiIntercomCodexHookCommand(hook["command"], command);
}

function mergeEvent(groups: readonly JsonObject[], event: string, command: string): JsonObject[] {
  const hook = {
    type: "command",
    command,
    ...(CONTEXT_EVENTS.has(event) ? { additionalContextLimit: 0 } : {}),
  };
  const merged: JsonObject[] = [];
  let replaced = false;
  for (const group of groups) {
    const hooks = hookObjects(group["hooks"]);
    const keep = hooks.filter((entry) => !isIntercom(entry, command));
    if (keep.length === hooks.length) {
      merged.push(group);
    } else if (keep.length > 0) {
      merged.push({ ...group, hooks: keep });
    } else if (!replaced) {
      // Reuse our group index so unrelated hooks keep their trust keys.
      merged.push({ hooks: [hook] });
      replaced = true;
    }
  }
  if (!replaced) {
    merged.push({ hooks: [hook] });
  }
  return merged;
}

function mergedHooks(original: string | undefined, command: string): string {
  const document: unknown = JSON.parse(original ?? "{}");
  if (!isRecord(document) || (document["hooks"] !== undefined && !isRecord(document["hooks"]))) {
    throw new Error("Invalid Codex hooks.json");
  }
  const hooks = { ...document["hooks"] };
  for (const event of EVENTS) {
    hooks[event] = mergeEvent(hookObjects(hooks[event] ?? []), event, command);
  }
  return `${JSON.stringify({ ...document, hooks }, null, 2)}\n`;
}

function checkEvent(hooks: readonly JsonObject[], event: string, command?: string): void {
  const matches = hooks.filter(
    (hook) =>
      typeof hook["eventName"] === "string" &&
      hook["eventName"].toLowerCase() === event.toLowerCase(),
  );
  const hook = matches[0];
  if (matches.length !== 1 || !hook) {
    throw new Error(`Expected one pi-intercom Codex hook for ${event}, found ${matches.length}`);
  }
  if (command !== undefined && hook["command"] !== command) {
    throw new Error(`Unexpected pi-intercom command for ${event}`);
  }
  if (hook["matcher"] !== undefined && hook["matcher"] !== null) {
    throw new Error(`The ${event} hook should run without a matcher`);
  }
  const limit = CONTEXT_EVENTS.has(event) ? 0 : null;
  if ("additionalContextLimit" in hook && hook["additionalContextLimit"] !== limit) {
    throw new Error(`Unexpected additionalContextLimit for ${event}`);
  }
}

async function listHooks(
  request: CodexRequest,
  home: string,
  command?: string,
): Promise<JsonObject[]> {
  return intercomHooks(await request("hooks/list", { cwds: [home] }), command);
}

function hookKey(hook: JsonObject): string {
  if (typeof hook["key"] !== "string" || hook["key"] === "") {
    throw new Error("Codex did not report the hook key");
  }
  return hook["key"];
}

function hookHashes(hooks: readonly JsonObject[], command: string): Map<string, string> {
  for (const event of EVENTS) {
    checkEvent(hooks, event, command);
  }
  const hashes = new Map<string, string>();
  for (const hook of hooks) {
    if (typeof hook["currentHash"] !== "string" || hook["currentHash"] === "") {
      throw new Error("Codex did not report the current hook hash");
    }
    hashes.set(hookKey(hook), hook["currentHash"]);
  }
  return hashes;
}

async function readConfig(request: CodexRequest, includeLayers: boolean): Promise<JsonObject> {
  const result = await request("config/read", { includeLayers });
  if (!isRecord(result) || !isRecord(result["config"])) {
    throw new Error("Missing config/read response from Codex");
  }
  return result;
}

function enabled(result: JsonObject): boolean {
  return (
    isRecord(result["config"]) &&
    isRecord(result["config"]["features"]) &&
    result["config"]["features"]["hooks"] === true
  );
}

function hookState(config: unknown): JsonObject | undefined {
  if (isRecord(config) && isRecord(config["hooks"]) && isRecord(config["hooks"]["state"])) {
    return config["hooks"]["state"];
  }
  return undefined;
}

function userLayerConfig(result: JsonObject): unknown {
  if (!isUnknownArray(result["layers"])) {
    return result["config"];
  }
  const user = result["layers"].find(
    (layer) => isRecord(layer) && isRecord(layer["name"]) && layer["name"]["type"] === "user",
  );
  return isRecord(user) ? user["config"] : undefined;
}

function userHookState(result: JsonObject): JsonObject {
  return hookState(userLayerConfig(result)) ?? {};
}

type PriorHooksFeature =
  | { readonly present: true; readonly value: unknown }
  | { readonly present: false };

function priorHooksFeature(result: JsonObject): PriorHooksFeature {
  const config = userLayerConfig(result);
  if (
    isRecord(config) &&
    isRecord(config["features"]) &&
    Object.hasOwn(config["features"], "hooks")
  ) {
    return { present: true, value: config["features"]["hooks"] };
  }
  return { present: false };
}

async function trustEdit(
  request: CodexRequest,
  hashes: ReadonlyMap<string, string>,
  staleKeys: readonly string[],
): Promise<JsonObject> {
  const replace = staleKeys.length > 0;
  const state: Record<string, unknown> = replace
    ? { ...userHookState(await readConfig(request, true)) }
    : {};
  for (const key of staleKeys) {
    delete state[key];
  }
  for (const [key, hash] of hashes) {
    state[key] = { enabled: true, trusted_hash: hash };
  }
  return { keyPath: "hooks.state", mergeStrategy: replace ? "replace" : "upsert", value: state };
}

async function verify(request: CodexRequest, home: string, command?: string): Promise<void> {
  if (!enabled(await readConfig(request, false))) {
    throw new Error("Codex hooks are not enabled in config.toml");
  }
  const hooks = await listHooks(request, home, command);
  for (const event of EVENTS) {
    checkEvent(hooks, event, command);
  }
  for (const hook of hooks) {
    if (!isTrustedHook(hook)) {
      throw new Error(`Codex hook is disabled or untrusted: ${hookKey(hook)}`);
    }
  }
}

export async function checkCodexHooks(options: HookOptions = {}): Promise<void> {
  const home = resolve(options.codexHome ?? defaultCodexHome());
  await withCodexAppServer(home, options.codexExe, (request) =>
    verify(request, home, options.hookCommand),
  );
}

interface InstallChanges {
  readonly priorState: JsonObject;
  readonly priorHooksFeature: PriorHooksFeature;
  wroteHooksFeature: boolean;
  wroteHooks: boolean;
  wroteTrust: boolean;
}

async function rollback(options: {
  readonly cause: unknown;
  readonly home: string;
  readonly executable: string | undefined;
  readonly changes: InstallChanges;
  readonly restoreHooks: () => void;
}): Promise<void> {
  const { changes } = options;
  const failures: Error[] = [];
  const edits: {
    readonly keyPath: string;
    readonly mergeStrategy: "replace";
    readonly value: unknown;
  }[] = [];
  if (changes.wroteHooksFeature) {
    edits.push({
      keyPath: "features.hooks",
      mergeStrategy: "replace",
      value: changes.priorHooksFeature.present ? changes.priorHooksFeature.value : null,
    });
  }
  if (changes.wroteTrust) {
    edits.push({ keyPath: "hooks.state", mergeStrategy: "replace", value: changes.priorState });
  }
  if (changes.wroteHooks) {
    try {
      options.restoreHooks();
    } catch (error) {
      failures.push(
        new Error(`Failed to restore hooks.json: ${errorMessage(error)}`, { cause: error }),
      );
    }
  }
  for (const edit of edits) {
    try {
      await withCodexAppServer(options.home, options.executable, (request) =>
        request("config/batchWrite", { edits: [edit] }),
      );
    } catch (error) {
      failures.push(
        new Error(`Failed to restore Codex ${edit.keyPath}: ${errorMessage(error)}`, {
          cause: error,
        }),
      );
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      [options.cause, ...failures],
      `${errorMessage(options.cause)}; rollback failed: ${failures.map(errorMessage).join("; ")}`,
    );
  }
}

async function acquireInstallLock(lock: string): Promise<() => void> {
  const deadline = performance.now() + INSTALL_LOCK_TIMEOUT_MS;
  do {
    const release = acquireSpawnClaim(lock);
    if (release !== undefined) {
      return release;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      break;
    }
    await delay(Math.min(50, remaining));
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for the Codex hooks install lock: ${lock}`);
}

export async function installCodexHooks(options: HookOptions = {}): Promise<void> {
  const home = resolve(options.codexHome ?? defaultCodexHome());
  mkdirSync(home, { recursive: true });
  const release = await acquireInstallLock(join(home, ".pi-intercom-hooks.lock"));
  try {
    await installLocked(home, options);
  } finally {
    release();
  }
}

async function installLocked(home: string, options: HookOptions): Promise<void> {
  const snapshotBefore = snapshot(join(home, "hooks.json"));
  const command = options.hookCommand ?? defaultHookCommand();
  const updated = mergedHooks(snapshotBefore.original, command);
  let changes: InstallChanges | undefined;
  try {
    await withCodexAppServer(home, options.codexExe, async (request) => {
      const initial = await readConfig(request, true);
      const progress: InstallChanges = {
        priorState: userHookState(initial),
        priorHooksFeature: priorHooksFeature(initial),
        wroteHooksFeature: false,
        wroteHooks: false,
        wroteTrust: false,
      };
      changes = progress;
      await applyInstallation({
        request,
        home,
        command,
        snapshotBefore,
        updated,
        progress,
        enable: !enabled(initial),
      });
    });
  } catch (error) {
    if (changes !== undefined) {
      await rollback({
        cause: error,
        home,
        executable: options.codexExe,
        changes,
        restoreHooks: snapshotBefore.restore,
      });
    }
    throw error;
  }
}

async function applyInstallation({
  request,
  home,
  command,
  snapshotBefore,
  updated,
  progress,
  enable,
}: {
  readonly request: CodexRequest;
  readonly home: string;
  readonly command: string;
  readonly snapshotBefore: ReturnType<typeof snapshot>;
  readonly updated: string;
  readonly progress: InstallChanges;
  readonly enable: boolean;
}): Promise<void> {
  if (enable) {
    progress.wroteHooksFeature = true;
    await request("config/batchWrite", {
      edits: [{ keyPath: "features.hooks", mergeStrategy: "replace", value: true }],
    });
  }
  const previous = (await listHooks(request, home, command)).map(hookKey);
  if (snapshotBefore.original !== updated) {
    writeFileAtomically(snapshotBefore.targetPath, updated, snapshotBefore.mode, () => {
      progress.wroteHooks = true;
    });
  }
  const hooks = await listHooks(request, home, command);
  const hashes = hookHashes(hooks, command);
  const stale = previous.filter((key) => !hashes.has(key));
  const trust = stale.length > 0 || !hooks.every(isTrustedHook);
  if (trust) {
    const edit = await trustEdit(request, hashes, stale);
    progress.wroteTrust = true;
    await request("config/batchWrite", { edits: [edit] });
  }
  await verify(request, home, command);
  if (!progress.wroteHooks && (enable || trust)) {
    const now = new Date();
    utimesSync(snapshotBefore.targetPath, now, now);
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        check: { type: "boolean" },
        "codex-home": { type: "string" },
        "hook-command": { type: "string" },
        "codex-exe": { type: "string" },
      },
    });
    const run = values.check === true ? checkCodexHooks : installCodexHooks;
    await run({
      codexHome: values["codex-home"],
      hookCommand: values["hook-command"],
      codexExe: values["codex-exe"],
    });
    console.log("All nine pi-intercom Codex hooks are enabled and trusted.");
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
