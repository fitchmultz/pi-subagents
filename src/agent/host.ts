import * as fs from "node:fs";
import * as path from "node:path";
import { findPackageJSON } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as SDK from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { readIntercomLineage } from "../pi-intercom/identity.ts";
import { isRecord } from "../shared/unknown.ts";

export { errorMessage as errorText } from "../shared/unknown.ts";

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

function isPackage(root: string): boolean {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) {
    return false;
  }
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    value.name === "@earendil-works/pi-coding-agent"
  );
}
function launcherPackage(): string | undefined {
  const entry = process.argv.at(1);
  if (entry === undefined) {
    return;
  }
  let directory = path.dirname(fs.realpathSync(entry));
  while (directory !== path.dirname(directory)) {
    if (isPackage(directory)) {
      return directory;
    }
    directory = path.dirname(directory);
  }
  return undefined;
}
export function packageRoot(): string {
  const configured = process.env.PI_PACKAGE_DIR;
  if (configured !== undefined && configured.length > 0) {
    if (!isPackage(configured)) {
      throw new Error("PI_PACKAGE_DIR is not a Pi SDK.");
    }
    return configured;
  }
  const launcher = launcherPackage();
  if (launcher !== undefined) {
    return launcher;
  }
  const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
  if (manifest === undefined) {
    throw new Error("Cannot locate the native Pi SDK.");
  }
  return path.dirname(manifest);
}
// Pi's resolution of this extension's SDK import: the running host in production installs,
// possibly a package-local copy in development checkouts.
let resolvedSDK: HostSDK | undefined;
export function rememberSDK(sdk: HostSDK): void {
  resolvedSDK = sdk;
}
function exportTarget(entry: unknown): string | undefined {
  if (typeof entry === "string") {
    return entry;
  }
  if (!isRecord(entry)) {
    return undefined;
  }
  return exportTarget(entry.import) ?? exportTarget(entry.default);
}
function isInside(rootDir: string, filePath: string): boolean {
  const relative = path.relative(rootDir, filePath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
function resolveExportPath(root: string, target: string): string | undefined {
  if (!target.startsWith("./") || target.includes("\0")) {
    return undefined;
  }
  const rootReal = fs.realpathSync(root);
  const candidate = path.resolve(rootReal, target);
  if (!isInside(rootReal, candidate)) {
    return undefined;
  }
  const resolved = fs.realpathSync(candidate);
  if (!isInside(rootReal, resolved) || !fs.statSync(resolved).isFile()) {
    return undefined;
  }
  return resolved;
}
function sdkEntry(root: string): string {
  const fallback = path.join(root, "dist/index.js");
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (!isRecord(manifest) || !isRecord(manifest.exports)) {
      return fallback;
    }
    const target = exportTarget(manifest.exports["./sdk"]);
    return target === undefined ? fallback : (resolveExportPath(root, target) ?? fallback);
  } catch {
    return fallback;
  }
}
export async function loadSDK(root: string): Promise<HostSDK> {
  // Reuse it only as the selected root. PI_PACKAGE_DIR replaces getPackageDir()'s own
  // location, so only an unset override proves that identity.
  if (
    resolvedSDK !== undefined &&
    (process.env.PI_PACKAGE_DIR ?? "") === "" &&
    fs.realpathSync(resolvedSDK.getPackageDir()) === fs.realpathSync(root)
  ) {
    return resolvedSDK;
  }
  // Selected host SDK, not a second package-local runtime hidden behind Jiti aliases.
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: selected host module must retain its runtime identity.
  const sdk: HostSDK = await import(pathToFileURL(sdkEntry(root)).href);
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
