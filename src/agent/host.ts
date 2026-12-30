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
  type GitPackageResolver,
  resolveRuntimeModulePath,
  useGitPackageResolver,
} from "../shared/runtime-module-path.ts";
import {
  hasErrorCode,
  isRecord,
  isUnknownArray,
  recordAt,
  type UnknownRecord,
} from "../shared/unknown.ts";

export { errorMessage as errorText } from "../shared/unknown.ts";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const DISK_SDK_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

// Fitch Pi shares the transcript with read-only listeners. Official Pi supplies a copy.
type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };
type BorrowedContext = DeepReadonly<SDK.ContextWithSystemEvent>;
export type BorrowedMessages = BorrowedContext["messages"];

// Official Pi ignores the subscription hints and types the handler result as mutable.
// Forward the typed arguments without claiming that the two hosts' overloads are identical.
export function turnEvents(pi: SDK.ExtensionAPI): {
  readonly on: {
    (
      event: "message_update",
      handler: SDK.ExtensionHandler<SDK.MessageUpdateEvent>,
      options: {
        assistantMessageEventTypes: SDK.MessageUpdateEvent["assistantMessageEvent"]["type"][];
      },
    ): void;
    (
      event: "context_with_system",
      handler: SDK.ExtensionHandler<BorrowedContext, DeepReadonly<SDK.ContextEventResult>>,
      options: { readOnly: true },
    ): void;
  };
} {
  return {
    on(...args) {
      Reflect.apply(pi.on.bind(pi), undefined, args);
    },
  };
}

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
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && ready instanceof Promise
    ? { owner: { pid }, ready: ready.then((accepted) => accepted === true) }
    : undefined;
}

/** A launcher may still own children while handing off or replacing a worker. */
export function retainsChildren(event: object): boolean {
  const disposition: unknown = Reflect.get(event, "disposition");
  return disposition === "handoff" || disposition === "provisional";
}

export type ShutdownMode = "retain" | "detach" | "release";

export function shutdownMode(event: { readonly reason: string }): ShutdownMode {
  if (event.reason === "reload" || retainsChildren(event)) {
    return "retain";
  }
  if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
    return "detach";
  }
  return "release";
}

type Settings = ReturnType<SDK.SettingsManager["getGlobalSettings"]>;

/** Fork-only exact native working state; official Pi lacks it, so its children stay resident. */
interface LocalWorkingState {
  readonly header: { readonly id: string };
  readonly model?: { readonly provider: string; readonly id: string };
  readonly sessionFile?: string;
  readonly leafId: string | null;
  readonly entries: readonly SDK.SessionEntry[];
  readonly settings: Settings;
  readonly settingsLayers: { global: Settings; project: Settings; overrides?: Settings };
}
type NativeWorkingState = typeof SDK extends { readWorkingSession: (file: string) => infer S }
  ? S
  : never;
export type WorkingState = [NativeWorkingState] extends [never]
  ? LocalWorkingState
  : NativeWorkingState;
interface ReplyBlock {
  readonly quote: string;
  readonly reply: string;
  readonly parts?: readonly { readonly quote: string | null; readonly reply: string }[];
}

// Fork-only capabilities stay optional even when the selected graph declares them.
type HostSDK = Omit<
  typeof SDK,
  | "readWorkingSession"
  | "writeWorkingSession"
  | "openWorkingSession"
  | "createBackgroundCommandExtension"
  | "createChangeWorkingDirExtension"
  | "resolveGitPackagePath"
  | "resolveRequestModel"
  | "parseReplyBlock"
> & {
  parseReplyBlock?: (text: string) => ReplyBlock | null;
  resolveGitPackagePath?: GitPackageResolver;
  readWorkingSession?: (file: string) => WorkingState;
  writeWorkingSession?: (file: string, state: WorkingState) => void;
  openWorkingSession?: (state: WorkingState) => SDK.SessionManager;
  createBackgroundCommandExtension?: (options: { hostWaits: boolean }) => SDK.ExtensionFactory;
  createChangeWorkingDirExtension?: () => SDK.ExtensionFactory;
  resolveRequestModel?: (
    model: Model<Api>,
    agentDir: string,
    signal?: AbortSignal,
  ) => Promise<Model<Api>>;
  resolveModelReference?: (
    request: { text: string; provider: string; thinkingSuffix: "strict"; fuzzy: false },
    models: readonly Model<Api>[],
    usable: (provider: string) => boolean,
  ) =>
    | { status: "resolved"; model: Model<Api>; thinkingLevel?: ThinkingLevel }
    | { status: "ambiguous" | "not-found" };
};

/** Workers can rely only on session APIs shared by the full and headless entries. */
export type WorkerSDK = Pick<
  HostSDK,
  | "AgentSession"
  | "ModelRegistry"
  | "SessionManager"
  | "SettingsManager"
  | "buildSessionContext"
  | "createAgentSessionFromServices"
  | "createAgentSessionRuntime"
  | "createAgentSessionServices"
  | "createBackgroundCommandExtension"
  | "createChangeWorkingDirExtension"
  | "createCodemodeExtension"
  | "createMcpExtension"
  | "createToolSearchExtension"
  | "openWorkingSession"
  | "parseSessionEntries"
  | "parseReplyBlock"
  | "readWorkingSession"
  | "resolveGitPackagePath"
  | "resolveModelReference"
  | "resolveRequestModel"
  | "writeWorkingSession"
>;

interface ResolvedSDKPackage {
  readonly root: string;
  readonly canonical: string;
  readonly manifest: UnknownRecord;
}

function packageManifest(root: string): UnknownRecord | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return isRecord(value) && value.name === PACKAGE_NAME ? value : undefined;
  } catch {
    // A release can disappear during discovery, including between stat and read.
    return undefined;
  }
}
function resolveSDKPackage(root: string): ResolvedSDKPackage | undefined {
  let canonical: string;
  try {
    // Resolve symlinks before reading package.json so the manifest and module files
    // always come from the exact same release even if a selector symlink switches.
    canonical = fs.realpathSync(root);
  } catch {
    return undefined;
  }
  const manifest = packageManifest(canonical);
  return manifest === undefined ? undefined : { root, canonical, manifest };
}
function packageEntryRoot(entry: string): ResolvedSDKPackage | undefined {
  let directory: string;
  try {
    directory = path.dirname(fs.realpathSync(entry));
  } catch {
    return undefined;
  }
  while (directory !== path.dirname(directory)) {
    const manifest = packageManifest(directory);
    if (manifest !== undefined) {
      return { root: directory, canonical: directory, manifest };
    }
    directory = path.dirname(directory);
  }
  return undefined;
}
function launcherPackage(): ResolvedSDKPackage | undefined {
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
function pathLauncherPackage(): ResolvedSDKPackage | undefined {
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
      const pkg = packageEntryRoot(candidate);
      if (pkg !== undefined) {
        return pkg;
      }
    } catch {
      // Unreadable or non-executable candidates cannot supply the host SDK.
    }
  }
  return undefined;
}
function bundledPackage(): ResolvedSDKPackage | undefined {
  try {
    const manifestPath = findPackageJSON(PACKAGE_NAME, import.meta.url);
    const root = manifestPath === undefined ? undefined : path.dirname(manifestPath);
    return root === undefined ? undefined : resolveSDKPackage(root);
  } catch {
    return undefined;
  }
}
function rememberedPackage(): ResolvedSDKPackage | undefined {
  if ((process.env.PI_PACKAGE_DIR ?? "") !== "" || resolvedSDK === undefined) {
    return undefined;
  }
  try {
    const root = resolvedSDK.getPackageDir();
    return root === "" ? undefined : resolveSDKPackage(root);
  } catch {
    return undefined;
  }
}
function discoveredPackage(): ResolvedSDKPackage | undefined {
  return launcherPackage() ?? rememberedPackage() ?? bundledPackage() ?? pathLauncherPackage();
}

// A headless owner may outlive its release before its first delegation.
const initialOverride = process.env.PI_PACKAGE_DIR ?? "";
let verifiedOverride =
  initialOverride !== "" && packageManifest(initialOverride) ? initialOverride : undefined;

export function packageRoot(): string {
  const configured = process.env.PI_PACKAGE_DIR;
  if (configured !== undefined && configured.length > 0) {
    if (packageManifest(configured) !== undefined) {
      verifiedOverride = configured;
      return configured;
    }
    if (configured !== verifiedOverride || fs.existsSync(configured)) {
      throw new Error("PI_PACKAGE_DIR is not a Pi SDK.");
    }
  }
  const discovered = discoveredPackage();
  if (discovered !== undefined) {
    return discovered.root;
  }
  throw new Error("Cannot locate the native Pi SDK.");
}
// Pi's resolution of this extension's SDK import: the running host in production installs,
// possibly a package-local copy in development checkouts.
let resolvedSDK: HostSDK | undefined;
let pendingSDK: Promise<void> | undefined;
let pendingTicket = 0;
let replyParser: HostSDK["parseReplyBlock"];

function bindCapabilities(sdk: WorkerSDK): void {
  useGitPackageResolver(sdk.resolveGitPackagePath);
  replyParser = sdk.parseReplyBlock;
}

function bindSDK(sdk: HostSDK): void {
  resolvedSDK = sdk;
  bindCapabilities(sdk);
}
export function rememberSDK(sdk: HostSDK | Promise<HostSDK>): void {
  const ticket = ++pendingTicket;
  if (sdk instanceof Promise) {
    pendingSDK = (async () => {
      try {
        const loaded = await sdk;
        if (pendingTicket === ticket) {
          bindSDK(loaded);
        }
      } catch {
        // Fall back to explicit sdkSpecifier resolution if preloading fails.
      } finally {
        if (pendingTicket === ticket) {
          pendingSDK = undefined;
        }
      }
    })();
    return;
  }
  pendingSDK = undefined;
  bindSDK(sdk);
}
export function preloadSDK(load: () => Promise<HostSDK>): Promise<void> | undefined {
  if (resolvedSDK === undefined && pendingSDK === undefined) {
    rememberSDK(load());
  }
  return pendingSDK;
}

interface OwnerInput {
  readonly request: string;
  readonly block: ReplyBlock | null;
}

function parseOwnerInput(invocation: string, input: string): OwnerInput {
  const block = replyParser?.(input) ?? null;
  const plain = block === null ? input.trim() : "";
  const request = invocation === "" ? plain : `${invocation} ${plain}`.trimEnd();
  return { request, block };
}

export function* parseOwnerInputs(text: string): Generator<OwnerInput> {
  // Pi joins queued prompts with blank lines. Skip each complete envelope before
  // looking for another command or a quoted reply in the caller's remaining text.
  let remaining = text;
  let invocation = "";
  let offset = 0;
  while (offset < remaining.length) {
    const skill = resolvedSDK?.parseSkillBlock(remaining.slice(offset));
    if (skill) {
      if (offset > 0 || invocation !== "") {
        yield parseOwnerInput(invocation, remaining.slice(0, offset));
      }
      invocation = `/skill:${skill.name}`;
      remaining = skill.userMessage ?? "";
      offset = 0;
      continue;
    }
    const gap = remaining.indexOf("\n\n<skill", offset);
    if (gap === -1) {
      break;
    }
    offset = gap + 2;
  }
  yield parseOwnerInput(invocation, remaining);
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, fs.realpathSync(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function localSDK(root: string, specifier: string, exported: unknown): string | undefined {
  try {
    const resolved = createRequire(path.join(root, "package.json")).resolve(specifier);
    if (resolved.startsWith("pi-virtual:")) {
      return launcherPackage()?.root === root ? resolved : explicitSDK(root, exported);
    }
    if (path.isAbsolute(resolved) && isWithinRoot(root, resolved)) {
      return pathToFileURL(resolved).href;
    }
  } catch {
    // The require conditions may not select an import-only export.
  }
  return undefined;
}

// A virtual host hook can hide the selected package's native SDK resolution.
// When every runtime condition points to the same plain file, there's no need
// to launch a second Node process just to rediscover that file.
function explicitSDK(root: string, exported: unknown): string | undefined {
  const target = isRecord(exported) ? exported.default : exported;
  if (
    typeof target !== "string" ||
    !/^\.\/(?:[\w-]+\/)*[\w-]+\.[cm]?js$/.test(target) ||
    target.toLowerCase().split("/").includes("node_modules") ||
    (isRecord(exported) &&
      Object.entries(exported).some(
        ([key, value]) =>
          key !== "types" && (value !== target || !["import", "default"].includes(key)),
      ))
  ) {
    return undefined;
  }
  const file = path.join(root, target);
  if (fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true && isWithinRoot(root, file)) {
    return pathToFileURL(file).href;
  }
  return undefined;
}

async function diskSDK(root: string, specifier: string): Promise<string | undefined> {
  try {
    // The bundled host's global hook can hide a different package's own export.
    // A fresh Node resolver sees that package's import conditions without the hook.
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `process.stdout.write(import.meta.resolve(${JSON.stringify(specifier)}))`,
      ],
      {
        cwd: root,
        env: { ...process.env, NODE_OPTIONS: "" },
        timeout: DISK_SDK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    const url = stdout.trim();
    const target = fileURLToPath(url);
    if (isWithinRoot(root, target) && fs.statSync(target).isFile()) {
      return url;
    }
  } catch {
    // This installation has no loadable target for this subpath.
  }
  return undefined;
}

async function sdkSpecifier(
  root: string,
  entries: readonly string[],
  resolvedManifest?: UnknownRecord,
): Promise<string> {
  const manifest = resolvedManifest ?? packageManifest(root);
  if (manifest === undefined) {
    throw new Error(`Not a Pi SDK package: ${root}`);
  }
  const exports = recordAt(manifest, "exports");
  for (const entry of entries) {
    const exported = exports?.[`./${entry}`];
    if (typeof exported !== "string" && !isRecord(exported) && !isUnknownArray(exported)) {
      continue;
    }
    const specifier = `${PACKAGE_NAME}/${entry}`;
    const resolved = localSDK(root, specifier, exported) ?? (await diskSDK(root, specifier));
    if (resolved !== undefined) {
      return resolved;
    }
  }
  const fallback = path.join(root, "dist/index.js");
  if (fs.statSync(fallback, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`Not a Pi SDK package: ${root}`);
  }
  if (!isWithinRoot(root, fallback)) {
    throw new Error(`Pi SDK target is outside its package: ${fallback}`);
  }
  return pathToFileURL(fallback).href;
}
function tryAvailableSDKPackage(root: string): ResolvedSDKPackage | undefined {
  const direct = resolveSDKPackage(root);
  if (direct !== undefined) {
    return direct;
  }
  const configured = process.env.PI_PACKAGE_DIR;
  if (configured !== undefined && configured !== "" && configured !== root) {
    const override = resolveSDKPackage(configured);
    if (override !== undefined) {
      return override;
    }
  }
  return discoveredPackage();
}

/** Saved launches and their inherited override can both name the same pruned release. */
export function tryAvailableSDKRoot(root: string): string | undefined {
  return tryAvailableSDKPackage(root)?.root;
}

function availableSDKPackage(root: string): ResolvedSDKPackage {
  const selected = tryAvailableSDKPackage(root);
  if (selected === undefined) {
    throw new Error(`Cannot locate the native Pi SDK for saved release: ${root}`);
  }
  return selected;
}

export function availableSDKRoot(root: string): string {
  return availableSDKPackage(root).root;
}
function canonicalSDKRoot(root: string): {
  readonly root: string;
  readonly manifest: UnknownRecord;
} {
  const resolved = availableSDKPackage(root);
  return { root: resolved.canonical, manifest: resolved.manifest };
}

let workerSDKRoot: string | undefined;

/** Bind the worker's assets, companion packages and import to one release. Never reselect on load. */
export function selectWorkerSDK(root: string): {
  readonly root: string;
  readonly load: () => Promise<WorkerSDK>;
} {
  const selected = canonicalSDKRoot(root).root;
  return {
    root: selected,
    async load(): Promise<WorkerSDK> {
      process.env.PI_PACKAGE_DIR = selected;
      const sdk = await loadExactSDK(selected, "worker");
      bindCapabilities(sdk);
      workerSDKRoot = selected;
      return sdk;
    },
  };
}

export async function loadSDK(root: string): Promise<HostSDK> {
  const selected = canonicalSDKRoot(root);
  let awaitedPending = false;
  if ((process.env.PI_PACKAGE_DIR ?? "") === "" && pendingSDK !== undefined) {
    awaitedPending = true;
    await pendingSDK;
  }
  // Reuse it only as the selected root. PI_PACKAGE_DIR replaces getPackageDir()'s own
  // location, so only an unset override proves that identity.
  if (resolvedSDK !== undefined && (process.env.PI_PACKAGE_DIR ?? "") === "") {
    try {
      if (fs.realpathSync(resolvedSDK.getPackageDir()) === selected.root) {
        return resolvedSDK;
      }
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  return loadExactSDK(selected.root, "full", awaitedPending ? undefined : selected.manifest);
}

type SDKByMode = { worker: WorkerSDK; full: HostSDK };
async function loadExactSDK<Mode extends keyof SDKByMode>(
  selected: string,
  mode: Mode,
  manifest?: UnknownRecord,
): Promise<SDKByMode[Mode]> {
  // The parent's viewer needs the interactive components omitted by ./headless.
  const specifier = await sdkSpecifier(
    selected,
    mode === "worker" ? ["headless", "sdk"] : ["sdk"],
    manifest,
  );
  // Selected host SDK, not a second package-local runtime hidden behind Jiti aliases.
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: selected host module must retain its runtime identity.
  const sdk: SDKByMode[Mode] = await import(specifier);
  return sdk;
}
export function runtimeEntry(): string {
  return resolveRuntimeModulePath(import.meta.url, "../index");
}

function hostAIEntry(sdkRoot: string): string {
  let canonicalRoot = sdkRoot;
  try {
    canonicalRoot = fs.realpathSync(sdkRoot);
  } catch {
    // Fall back to the provided path so findPackageJSON reports the exact root.
  }
  // Once the selected worker SDK has loaded extensions, its bundle already owns pi-ai.
  // Never use a package-local peer or the parent's virtual modules for another release.
  if (workerSDKRoot !== undefined && workerSDKRoot === canonicalRoot) {
    try {
      const resolved = import.meta.resolve("@earendil-works/pi-ai");
      if (resolved.startsWith("pi-virtual:")) {
        return resolved;
      }
    } catch {
      // Unbundled hosts need not expose pi-ai to this package.
    }
  }
  const manifest = findPackageJSON(
    "@earendil-works/pi-ai",
    pathToFileURL(path.join(canonicalRoot, "dist/index.js")),
  );
  if (manifest === undefined) {
    throw new Error(`Cannot locate @earendil-works/pi-ai for Pi host ${sdkRoot}`);
  }
  return pathToFileURL(path.join(path.dirname(manifest), "dist/index.js")).href;
}

/** Resolve pi-ai from the selected SDK, including in detached workers and Antigravity. */
export async function loadHostAI(sdkRoot: string): Promise<UnknownRecord> {
  const entry = hostAIEntry(sdkRoot);
  const ai: unknown = await import(entry);
  if (!isRecord(ai)) {
    throw new Error(`Invalid Pi AI module at ${entry}`);
  }
  return ai;
}

export function isChild(): boolean {
  return readIntercomLineage() !== undefined;
}
