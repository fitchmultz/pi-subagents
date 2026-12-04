import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, findPackageJSON } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type * as SDK from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { readIntercomLineage } from "../pi-intercom/identity.ts";
import {
  hasErrorCode,
  isRecord,
  isUnknownArray,
  recordAt,
  type UnknownRecord,
} from "../shared/unknown.ts";

export { errorMessage as errorText } from "../shared/unknown.ts";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const SDK_SPECIFIER = `${PACKAGE_NAME}/sdk`;
const execFileAsync = promisify(execFile);

/** Native fork lifetime owner; structural detection keeps official Pi supported. */
export interface ManagedHost {
  readonly owner: { readonly pid: number };
  readonly ready: Promise<boolean>;
}
export function managedHost(context: SDK.ExtensionContext): ManagedHost | undefined {
  const host: unknown = Reflect.get(context, "managedHost");
  if (typeof host !== "object" || host === null) {
    return undefined;
  }
  const owner: unknown = Reflect.get(host, "owner");
  const pid: unknown =
    typeof owner === "object" && owner !== null ? Reflect.get(owner, "pid") : undefined;
  const ready: unknown = Reflect.get(host, "ready");
  return typeof pid === "number" && Number.isSafeInteger(pid) && ready instanceof Promise
    ? { owner: { pid }, ready: ready.then((accepted) => accepted === true) }
    : undefined;
}

/** A launcher may still own children while handing off or replacing a worker. */
export function retainsChildren(event: object): boolean {
  const disposition: unknown = Reflect.get(event, "disposition");
  return disposition === "handoff" || disposition === "provisional";
}

/** Fork-only exact native working state; official Pi lacks it, so its children stay resident. */
interface LocalWorkingState {
  readonly header: { readonly id: string };
  readonly sessionFile?: string;
  readonly leafId: string | null;
  readonly entries: readonly SDK.SessionEntry[];
}
type NativeWorkingState = typeof SDK extends { readWorkingSession: (file: string) => infer S }
  ? S
  : never;
export type WorkingState = [NativeWorkingState] extends [never]
  ? LocalWorkingState
  : NativeWorkingState;
// Working sessions stay optional even when the selected graph declares them, so both hosts
// keep one checked path. The native resolver and the background command extension are
// optional until official Pi exports them.
type HostSDK = Omit<
  typeof SDK,
  | "readWorkingSession"
  | "writeWorkingSession"
  | "openWorkingSession"
  | "createBackgroundCommandExtension"
> & {
  readWorkingSession?: (file: string) => WorkingState;
  writeWorkingSession?: (file: string, state: WorkingState) => void;
  openWorkingSession?: (state: WorkingState) => SDK.SessionManager;
  createBackgroundCommandExtension?: (options: { hostWaits: boolean }) => SDK.ExtensionFactory;
  resolveModelReference?: (
    request: { text: string; provider: string; thinkingSuffix: "strict"; fuzzy: false },
    models: readonly Model<Api>[],
    usable: (provider: string) => boolean,
  ) =>
    | { status: "resolved"; model: Model<Api>; thinkingLevel?: ThinkingLevel }
    | { status: "ambiguous" | "not-found" };
};

function packageManifest(root: string): UnknownRecord | undefined {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  return isRecord(value) && value.name === PACKAGE_NAME ? value : undefined;
}
function packageEntryRoot(entry: string): string | undefined {
  let directory = path.dirname(fs.realpathSync(entry));
  while (directory !== path.dirname(directory)) {
    if (packageManifest(directory) !== undefined) {
      return directory;
    }
    directory = path.dirname(directory);
  }
  return undefined;
}
function launcherPackage(): string | undefined {
  const entry = process.argv.at(1);
  return entry === undefined ? undefined : packageEntryRoot(entry);
}
function candidateLauncherDirs(): string[] {
  const home = os.homedir();
  const prefix = process.env.PREFIX;
  return [
    ...(process.env.PATH ?? "").split(path.delimiter),
    ...(prefix !== undefined && prefix !== "" ? [path.join(prefix, "bin")] : []),
    path.join(home, ".local", "bin"),
    path.join(home, ".local", "share", "npm-global", "bin"),
  ];
}
function pathLauncherPackage(): string | undefined {
  for (const dir of candidateLauncherDirs()) {
    if (dir === "") {
      continue;
    }
    const candidate = path.join(dir, "pi");
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() !== true) {
        continue;
      }
      fs.accessSync(candidate, fs.constants.X_OK);
      const root = packageEntryRoot(candidate);
      if (root !== undefined) {
        return root;
      }
    } catch {
      // Unreadable or non-executable candidates cannot supply the host SDK.
    }
  }
  return undefined;
}
function bundledPackage(): string | undefined {
  try {
    const manifest = findPackageJSON(PACKAGE_NAME, import.meta.url);
    return manifest === undefined ? undefined : path.dirname(manifest);
  } catch (error) {
    if (hasErrorCode(error, "ERR_MODULE_NOT_FOUND")) {
      return undefined;
    }
    throw error;
  }
}
export function packageRoot(): string {
  const configured = process.env.PI_PACKAGE_DIR;
  if (configured !== undefined && configured.length > 0) {
    if (packageManifest(configured) === undefined) {
      throw new Error("PI_PACKAGE_DIR is not a Pi SDK.");
    }
    return configured;
  }
  const launcher = launcherPackage();
  if (launcher !== undefined) {
    return launcher;
  }
  const bundled = bundledPackage();
  if (bundled !== undefined) {
    return bundled;
  }
  const fromPath = pathLauncherPackage();
  if (fromPath !== undefined) {
    return fromPath;
  }
  throw new Error("Cannot locate the native Pi SDK.");
}
// Pi's resolution of this extension's SDK import: the running host in production installs,
// possibly a package-local copy in development checkouts.
let resolvedSDK: HostSDK | undefined;
export function rememberSDK(sdk: HostSDK): void {
  resolvedSDK = sdk;
}
function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, fs.realpathSync(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function localSDK(root: string): string | undefined {
  try {
    const resolved = createRequire(path.join(root, "package.json")).resolve(SDK_SPECIFIER);
    if (resolved.startsWith("pi-virtual:") && launcherPackage() === root) {
      return resolved;
    }
    if (path.isAbsolute(resolved) && isWithinRoot(root, resolved)) {
      return pathToFileURL(resolved).href;
    }
  } catch {
    // The require conditions may not select an import-only export.
  }
  return undefined;
}

async function diskSDK(root: string): Promise<string | undefined> {
  try {
    // The bundled host's global hook can hide a different package's own export.
    // A fresh Node resolver sees that package's import conditions without the hook.
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `process.stdout.write(import.meta.resolve(${JSON.stringify(SDK_SPECIFIER)}))`,
      ],
      { cwd: root, env: { ...process.env, NODE_OPTIONS: "" } },
    );
    const url = stdout.trim();
    const target = fileURLToPath(url);
    if (isWithinRoot(root, target) && fs.statSync(target).isFile()) {
      return url;
    }
  } catch {
    // This installation has no loadable ./sdk target.
  }
  return undefined;
}

async function sdkSpecifier(root: string): Promise<string> {
  const manifest = packageManifest(root);
  if (manifest === undefined) {
    throw new Error(`Not a Pi SDK package: ${root}`);
  }
  const exported = recordAt(manifest, "exports")?.["./sdk"];
  if (typeof exported === "string" || isRecord(exported) || isUnknownArray(exported)) {
    const specifier = localSDK(root) ?? (await diskSDK(root));
    if (specifier !== undefined) {
      return specifier;
    }
  }
  const fallback = path.join(root, "dist/index.js");
  if (!isWithinRoot(root, fallback)) {
    throw new Error(`Pi SDK target is outside its package: ${fallback}`);
  }
  return pathToFileURL(fallback).href;
}
export async function loadSDK(root: string): Promise<HostSDK> {
  const selected = fs.realpathSync(root);
  // Reuse it only as the selected root. PI_PACKAGE_DIR replaces getPackageDir()'s own
  // location, so only an unset override proves that identity.
  if (
    resolvedSDK !== undefined &&
    (process.env.PI_PACKAGE_DIR ?? "") === "" &&
    fs.realpathSync(resolvedSDK.getPackageDir()) === selected
  ) {
    return resolvedSDK;
  }
  const specifier = await sdkSpecifier(selected);
  // Selected host SDK, not a second package-local runtime hidden behind Jiti aliases.
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: selected host module must retain its runtime identity.
  const sdk: HostSDK = await import(specifier);
  return sdk;
}
export function runtimeEntry(): string {
  return fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../index.ts" : "../index.js", import.meta.url),
  );
}
export function isChild(): boolean {
  return readIntercomLineage() !== undefined;
}

/**
 * In @earendil-works/pi-coding-agent@1.8.0, `createAgentSessionServices` registers pending
 * extension providers (`dist/core/agent-session-services.js:70-108`), and each registration fires
 * an unawaited `void this.refresh(...)` (`dist/core/model-runtime.js:645,679`) that races the
 * awaited `modelRuntime.refresh({ allowNetwork: false })`. When an unawaited refresh finishes
 * `ModelConfig.load` second and increments `availabilityRefreshSeq` (`model-runtime.js:178,191`),
 * `createAgentSessionServices` resolves before `snapshot.configuredProviders` includes the
 * newly registered provider. Re-run `refresh({ allowNetwork: false })` when a live-authenticated
 * provider is still missing from the synchronous snapshot.
 */
export async function settleModelAvailability(modelRuntime: {
  readonly getAvailable: () => Promise<readonly { readonly provider: string }[]>;
  readonly hasConfiguredAuth: (provider: string) => boolean;
  readonly refresh: (options?: { allowNetwork?: boolean }) => Promise<unknown>;
}): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const live = await modelRuntime.getAvailable();
    if (live.every((model) => modelRuntime.hasConfiguredAuth(model.provider))) {
      return;
    }
    await modelRuntime.refresh({ allowNetwork: false });
  }
}
