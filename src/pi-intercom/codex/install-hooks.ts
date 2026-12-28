import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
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

function snapshot(path: string): { original: string | undefined; restore: () => void } {
  try {
    const bytes = readFileSync(path);
    const { atimeMs, mtimeMs } = statSync(path);
    return {
      original: bytes.toString("utf8"),
      restore: () => {
        writeFileSync(path, bytes);
        utimesSync(path, atimeMs / 1000, mtimeMs / 1000);
      },
    };
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return { original: undefined, restore: () => rmSync(path, { force: true }) };
    }
    throw error;
  }
}

function isIntercom(hook: JsonObject, command?: string): boolean {
  return hook.type === "command" && isPiIntercomCodexHookCommand(hook.command, command);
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
    const hooks = hookObjects(group.hooks);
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
  if (!isRecord(document) || (document.hooks !== undefined && !isRecord(document.hooks))) {
    throw new Error("Invalid Codex hooks.json");
  }
  const hooks = { ...document.hooks };
  for (const event of EVENTS) {
    hooks[event] = mergeEvent(hookObjects(hooks[event] ?? []), event, command);
  }
  return `${JSON.stringify({ ...document, hooks }, null, 2)}\n`;
}

function checkEvent(hooks: readonly JsonObject[], event: string, command?: string): void {
  const matches = hooks.filter(
    (hook) =>
      typeof hook.eventName === "string" && hook.eventName.toLowerCase() === event.toLowerCase(),
  );
  const hook = matches[0];
  if (matches.length !== 1 || !hook) {
    throw new Error(`Expected one pi-intercom Codex hook for ${event}, found ${matches.length}`);
  }
  if (command !== undefined && hook.command !== command) {
    throw new Error(`Unexpected pi-intercom command for ${event}`);
  }
  if (hook.matcher !== undefined && hook.matcher !== null) {
    throw new Error(`The ${event} hook should run without a matcher`);
  }
  const limit = CONTEXT_EVENTS.has(event) ? 0 : null;
  if ("additionalContextLimit" in hook && hook.additionalContextLimit !== limit) {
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
  if (typeof hook.key !== "string" || hook.key === "") {
    throw new Error("Codex did not report the hook key");
  }
  return hook.key;
}

function hookHashes(hooks: readonly JsonObject[], command: string): Map<string, string> {
  for (const event of EVENTS) {
    checkEvent(hooks, event, command);
  }
  const hashes = new Map<string, string>();
  for (const hook of hooks) {
    if (typeof hook.currentHash !== "string" || hook.currentHash === "") {
      throw new Error("Codex did not report the current hook hash");
    }
    hashes.set(hookKey(hook), hook.currentHash);
  }
  return hashes;
}

async function readConfig(request: CodexRequest, includeLayers: boolean): Promise<JsonObject> {
  const result = await request("config/read", { includeLayers });
  if (!isRecord(result) || !isRecord(result.config)) {
    throw new Error("Missing config/read response from Codex");
  }
  return result;
}

function enabled(result: JsonObject): boolean {
  return (
    isRecord(result.config) &&
    isRecord(result.config.features) &&
    result.config.features.hooks === true
  );
}

function hookState(config: unknown): JsonObject | undefined {
  if (isRecord(config) && isRecord(config.hooks) && isRecord(config.hooks.state)) {
    return config.hooks.state;
  }
  return undefined;
}

function userHookState(result: JsonObject): JsonObject {
  const layers = isUnknownArray(result.layers) ? result.layers : [];
  const user = layers.find(
    (layer) => isRecord(layer) && isRecord(layer.name) && layer.name.type === "user",
  );
  return hookState(isRecord(user) ? user.config : undefined) ?? hookState(result.config) ?? {};
}

type PriorHooksFeature =
  | { readonly present: true; readonly value: unknown }
  | { readonly present: false };

function priorHooksFeature(result: JsonObject): PriorHooksFeature {
  const layers = isUnknownArray(result.layers) ? result.layers : undefined;
  let config: unknown;
  if (layers === undefined) {
    config = result.config;
  } else {
    const user = layers.find(
      (layer) => isRecord(layer) && isRecord(layer.name) && layer.name.type === "user",
    );
    config = isRecord(user) && isRecord(user.config) ? user.config : undefined;
  }
  if (isRecord(config) && isRecord(config.features) && Object.hasOwn(config.features, "hooks")) {
    return { present: true, value: config.features.hooks };
  }
  return { present: false };
}

async function trustHooks(
  request: CodexRequest,
  hashes: ReadonlyMap<string, string>,
  staleKeys: readonly string[],
): Promise<void> {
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
  await request("config/batchWrite", {
    edits: [
      { keyPath: "hooks.state", mergeStrategy: replace ? "replace" : "upsert", value: state },
    ],
  });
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

async function rollback(options: {
  readonly cause: unknown;
  readonly request: CodexRequest;
  readonly priorState: JsonObject;
  readonly priorHooksFeature: PriorHooksFeature;
  readonly wroteHooksFeature: boolean;
  readonly wroteHooks: boolean;
  readonly wroteTrust: boolean;
  readonly restoreHooks: () => void;
}): Promise<void> {
  const failures: Error[] = [];
  if (options.wroteHooksFeature) {
    try {
      await options.request("config/batchWrite", {
        edits: [
          {
            keyPath: "features.hooks",
            mergeStrategy: "replace",
            value: options.priorHooksFeature.present ? options.priorHooksFeature.value : null,
          },
        ],
      });
    } catch (error) {
      failures.push(
        new Error(`Failed to restore Codex features.hooks: ${errorMessage(error)}`, {
          cause: error,
        }),
      );
    }
  }
  if (options.wroteHooks) {
    try {
      options.restoreHooks();
    } catch (error) {
      failures.push(
        new Error(`Failed to restore hooks.json: ${errorMessage(error)}`, { cause: error }),
      );
    }
  }
  if (options.wroteTrust) {
    try {
      await options.request("config/batchWrite", {
        edits: [{ keyPath: "hooks.state", mergeStrategy: "replace", value: options.priorState }],
      });
    } catch (error) {
      failures.push(
        new Error(`Failed to restore Codex hooks.state: ${errorMessage(error)}`, { cause: error }),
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

export async function installCodexHooks(options: HookOptions = {}): Promise<void> {
  const home = resolve(options.codexHome ?? defaultCodexHome());
  mkdirSync(home, { recursive: true });
  const path = join(home, "hooks.json");
  const command = options.hookCommand ?? defaultHookCommand();
  const { original, restore } = snapshot(path);
  const updated = mergedHooks(original, command);
  const hooksChanged = original !== updated;
  await withCodexAppServer(home, options.codexExe, async (request) => {
    const initial = await readConfig(request, true);
    const priorState = userHookState(initial);
    const previousHooksFeature = priorHooksFeature(initial);
    const enable = !enabled(initial);
    let wroteHooksFeature = false;
    let wroteHooks = false;
    let wroteTrust = false;
    try {
      if (enable) {
        await request("config/batchWrite", {
          edits: [{ keyPath: "features.hooks", mergeStrategy: "replace", value: true }],
        });
        wroteHooksFeature = true;
      }
      const previous = (await listHooks(request, home, command)).map(hookKey);
      if (hooksChanged) {
        wroteHooks = true;
        writeFileSync(path, updated, { mode: 0o600 });
      }
      const hooks = await listHooks(request, home, command);
      const hashes = hookHashes(hooks, command);
      const stale = previous.filter((key) => !hashes.has(key));
      const trust = stale.length > 0 || !hooks.every(isTrustedHook);
      if (trust) {
        await trustHooks(request, hashes, stale);
        wroteTrust = true;
      }
      await verify(request, home, command);
      if (!hooksChanged && (enable || trust)) {
        const now = new Date();
        utimesSync(path, now, now);
      }
    } catch (error) {
      await rollback({
        cause: error,
        request,
        priorState,
        priorHooksFeature: previousHooksFeature,
        wroteHooksFeature,
        wroteHooks,
        wroteTrust,
        restoreHooks: restore,
      });
      throw error;
    }
  });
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
