import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, isRecord, isUnknownArray } from "../validation.ts";
import { defaultCodexHome, listCodexHooks } from "./app-server.ts";
import { resolveCodexExecutable } from "./wake.ts";

const DESKTOP_CODEX =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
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

function isPiIntercomCodexHookCommand(command: unknown, configured?: string): boolean {
  return (
    typeof command === "string" &&
    (command === configured ||
      /(?:^|[\s/'"])pi-intercom\/codex\/hook-cli\.(?:[cm]?js|ts)['"]?\s*$/.test(
        command.replaceAll("\\", "/"),
      ))
  );
}

function objects(value: unknown): readonly JsonObject[] {
  if (!isUnknownArray(value) || !value.every(isRecord)) {
    throw new Error("Expected a Codex hook list");
  }
  return value;
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function readHooks(path: string): { document: JsonObject; hooks: JsonObject } {
  const document: unknown = JSON.parse(readOptional(path) ?? "{}");
  if (!isRecord(document) || (document.hooks !== undefined && !isRecord(document.hooks))) {
    throw new Error(`Invalid Codex hooks in ${path}`);
  }
  return { document, hooks: document.hooks ?? {} };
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
    const hooks = objects(group.hooks);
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

function writeHooks(path: string, command: string): boolean {
  const { document, hooks } = readHooks(path);
  const merged = { ...hooks };
  for (const event of EVENTS) {
    merged[event] = mergeEvent(objects(hooks[event] ?? []), event, command);
  }
  return writeChanged(path, `${JSON.stringify({ ...document, hooks: merged }, null, 2)}\n`);
}

function writeChanged(path: string, content: string): boolean {
  if (readOptional(path) === content) {
    return false;
  }
  writeFileSync(path, content, { mode: 0o600 });
  return true;
}

// Edit only the named tables and scalar values. Keep the original lines,
// including comments, indentation, line endings and unrelated TOML, intact.
interface Table {
  readonly name: string;
  readonly lines: string[];
}

function tableName(line: string): string | undefined {
  const header = /^\s*\[(.+?)\]\s*(?:#.*)?$/.exec(line.trimEnd())?.[1]?.trim();
  if (header === undefined) {
    return undefined;
  }
  const key = /^hooks\s*\.\s*state\s*\.\s*(".*"|'.*')$/.exec(header)?.[1];
  if (key === undefined) {
    return header;
  }
  try {
    const decoded: unknown = key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key);
    return typeof decoded === "string" ? stateName(decoded) : header;
  } catch {
    // Unrelated TOML keys may use escapes JSON does not support, e.g. \U.
    return header;
  }
}

function stateName(key: string): string {
  return `hooks.state.${JSON.stringify(key)}`;
}

// A multiline instruction string can itself contain TOML examples. Only
// split on newlines outside strings and comments.
function* configLines(config: string): Generator<string> {
  const tokens =
    /#[^\n]*|"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\n/g;
  let start = 0;
  for (const match of config.matchAll(tokens)) {
    if (match[0] === "\n") {
      yield config.slice(start, match.index + 1);
      start = match.index + 1;
    }
  }
  if (start < config.length) {
    yield config.slice(start);
  }
}

function parseTables(config: string): Table[] {
  let current: Table = { name: "", lines: [] };
  const tables = [current];
  for (const line of configLines(config)) {
    const name = tableName(line);
    if (name !== undefined) {
      current = { name, lines: [] };
      tables.push(current);
    }
    current.lines.push(line);
  }
  return tables;
}

const SETTING =
  /^(\s*(hooks|enabled|trusted_hash)\s*=\s*)(true|false|"[^"]*"|'[^']*')(?=\s*(?:#.*)?\s*$)/;

function setting(table: Table | undefined, key: string): string | undefined {
  for (const line of table?.lines ?? []) {
    const match = SETTING.exec(line);
    if (match?.[2] === key) {
      return match[3];
    }
  }
  return undefined;
}

function upsert(
  tables: Table[],
  name: string,
  settings: Readonly<Record<string, string>>,
  eol: string,
): void {
  let table = tables.find((item) => item.name === name);
  if (!table) {
    const last = tables.at(-1)?.lines.at(-1) ?? "";
    const separator = last.endsWith("\n") || last === "" ? "" : eol;
    table = { name, lines: [`${separator}[${name}]${eol}`] };
    tables.push(table);
  }
  for (const [key, value] of Object.entries(settings)) {
    const index = table.lines.findIndex((line) => SETTING.exec(line)?.[2] === key);
    const original = table.lines[index];
    if (original !== undefined) {
      table.lines[index] = original.replace(SETTING, (_match, prefix: string) => prefix + value);
    } else {
      const last = table.lines.findLastIndex((line) => !/^\s*(?:#|$)/.test(line));
      const separator = table.lines[last]?.endsWith("\n") === true ? "" : eol;
      table.lines.splice(last + 1, 0, `${separator}${key} = ${value}${eol}`);
    }
  }
}

function configure(
  config: string,
  hashes: ReadonlyMap<string, string> = new Map(),
  previous: ReadonlyMap<string, string> = new Map(),
): string {
  const eol = config.includes("\r\n") ? "\r\n" : "\n";
  const stale = new Set([...previous.keys()].filter((key) => !hashes.has(key)).map(stateName));
  const tables = parseTables(config);
  upsert(tables, "features", { hooks: "true" }, eol);
  for (const [key, hash] of hashes) {
    upsert(tables, stateName(key), { enabled: "true", trusted_hash: JSON.stringify(hash) }, eol);
  }
  return tables
    .flatMap((table) =>
      stale.has(table.name) ? table.lines.filter((line) => /^\s*(?:#|$)/.test(line)) : table.lines,
    )
    .join("");
}

function hookIndex(groups: unknown): string | undefined {
  for (const [i, group] of objects(groups).entries()) {
    const index = objects(group.hooks).findIndex((hook) => isIntercom(hook));
    if (index !== -1) {
      return `${i}:${index}`;
    }
  }
  return undefined;
}

/** A hub may first see a thread through MCP, with no hook evidence yet. */
export function readTrustedCodexHooksMtimeMs(codexHome = defaultCodexHome()): number | undefined {
  try {
    const path = join(codexHome, "hooks.json");
    const config = join(codexHome, "config.toml");
    const { hooks } = readHooks(path);
    const index = hookIndex(hooks.PostToolUse);
    if (
      index === undefined ||
      hookIndex(hooks.PreToolUse) === undefined ||
      hookIndex(hooks.Stop) === undefined
    ) {
      return undefined;
    }
    const tables = parseTables(readFileSync(config, "utf8"));
    const features = tables.find((table) => table.name === "features");
    const name = stateName(`${realpathSync(path)}:post_tool_use:${index}`);
    const state = tables.find((table) => table.name === name);
    if (
      setting(features, "hooks") !== "true" ||
      setting(state, "enabled") !== "true" ||
      !/^['"]\S+['"]$/.test(setting(state, "trusted_hash") ?? "")
    ) {
      return undefined;
    }
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

async function list(home: string, exe?: string): Promise<unknown> {
  try {
    return await listCodexHooks(home, resolveCodexExecutable(exe));
  } catch (error) {
    if (
      exe !== undefined ||
      process.platform !== "darwin" ||
      !isRecord(error) ||
      error.code !== "ENOENT" ||
      !existsSync(DESKTOP_CODEX)
    ) {
      throw error;
    }
    return listCodexHooks(home, DESKTOP_CODEX);
  }
}

function validateDiagnostics(result: JsonObject): void {
  for (const key of ["warnings", "errors"]) {
    const messages = result[key];
    if (isUnknownArray(messages) && messages.length > 0) {
      throw new Error(`Codex hook ${key}: ${JSON.stringify(messages)}`);
    }
  }
}

function intercomHooks(result: unknown, command?: string): JsonObject[] {
  if (!isRecord(result)) {
    throw new Error("Missing hooks/list response");
  }
  validateDiagnostics(result);
  return objects(result.data).flatMap((group) => {
    validateDiagnostics(group);
    return objects(group.hooks).filter(
      (hook) =>
        hook.source === "user" &&
        hook.handlerType === "command" &&
        isPiIntercomCodexHookCommand(hook.command, command),
    );
  });
}

function hookHashes(hooks: readonly JsonObject[], verify: boolean): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const hook of hooks) {
    if (
      typeof hook.key !== "string" ||
      typeof hook.currentHash !== "string" ||
      hook.currentHash === ""
    ) {
      throw new Error("Codex did not report the hook key and current hash");
    }
    if (verify && (hook.enabled !== true || hook.trustStatus !== "trusted")) {
      throw new Error(`Codex hook is disabled or untrusted: ${hook.key}`);
    }
    hashes.set(hook.key, hook.currentHash);
  }
  return hashes;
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

async function inspect(
  home: string,
  options: HookOptions,
  phase: "before" | "install" | "check",
): Promise<Map<string, string>> {
  const hooks = intercomHooks(await list(home, options.codexExe), options.hookCommand);
  if (phase === "before") {
    return hookHashes(hooks, false);
  }
  for (const event of EVENTS) {
    checkEvent(hooks, event, options.hookCommand);
  }
  return hookHashes(hooks, phase === "check");
}

export async function checkCodexHooks(options: HookOptions = {}): Promise<void> {
  const home = resolve(options.codexHome ?? defaultCodexHome());
  const tables = parseTables(readOptional(join(home, "config.toml")) ?? "");
  if (
    setting(
      tables.find((table) => table.name === "features"),
      "hooks",
    ) !== "true"
  ) {
    throw new Error("Codex hooks are not enabled in [features]");
  }
  await inspect(home, options, "check");
}

export async function installCodexHooks(options: HookOptions = {}): Promise<void> {
  const home = resolve(options.codexHome ?? defaultCodexHome());
  mkdirSync(home, { recursive: true });
  const config = join(home, "config.toml");
  // Disabled hooks don't appear in hooks/list, including the old keys we must retire.
  const featureChanged = writeChanged(config, configure(readOptional(config) ?? ""));
  const previous = await inspect(home, options, "before");
  const configured = { ...options, hookCommand: options.hookCommand ?? defaultHookCommand() };
  const hooksPath = join(home, "hooks.json");
  const hooksChanged = writeHooks(hooksPath, configured.hookCommand);
  const hashes = await inspect(home, configured, "install");
  const trustChanged = writeChanged(
    config,
    configure(readFileSync(config, "utf8"), hashes, previous),
  );
  // Use hooks.json as the activation timestamp; Codex often rewrites unrelated settings.
  if (!hooksChanged && (featureChanged || trustChanged)) {
    const now = new Date();
    utimesSync(hooksPath, now, now);
  }
  await checkCodexHooks(configured);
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
