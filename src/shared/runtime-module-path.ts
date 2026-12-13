import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "./unknown.ts";

const generation = /^\.pi-git-[a-zA-Z0-9]{6}$/;

// Use the SDK Pi already loaded. Standalone bridges have no host peer to import.
let resolveGitPackagePath: unknown;
export function useGitPackageResolver(codingAgent: object): void {
  resolveGitPackagePath = Reflect.get(codingAgent, "resolveGitPackagePath");
}

function checkout(filePath: string): string | undefined {
  if (filePath.includes(".pi-git-")) {
    for (let dir = filePath; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (generation.test(path.basename(dir))) {
        return dir;
      }
    }
  }
  return undefined;
}

function managedSelector(dir: string): string | undefined {
  const state = `${dir}.state`;
  try {
    if (
      fs.lstatSync(state, { throwIfNoEntry: false })?.isDirectory() !== true ||
      !fs.existsSync(path.join(state, "stamp"))
    ) {
      return undefined;
    }
    const owner = fs.readFileSync(path.join(state, "owner"), "utf8").trim();
    if (["", ".", ".."].includes(owner) || owner !== path.basename(owner)) {
      return undefined;
    }
    return path.join(path.dirname(dir), owner);
  } catch {
    // Missing or unreadable checkout metadata cannot establish a selector.
    return undefined;
  }
}

/** A selector may have been removed, replaced or retargeted since import. */
function selectedCheckout(live: string): string | undefined {
  try {
    const link = fs.readlinkSync(live);
    if (!generation.test(link)) {
      return undefined;
    }
    const target = path.join(path.dirname(live), link);
    return fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true &&
      managedSelector(target) === live
      ? target
      : undefined;
  } catch {
    return undefined;
  }
}

// Standalone bridges cannot rely on a host SDK or a Pi reader pin. Remember
// the owner before pruning removes the sidecar, but recheck its link on use.
const runningCheckout = checkout(fileURLToPath(import.meta.url));
const runningSelector =
  runningCheckout === undefined ? undefined : managedSelector(runningCheckout);

/** Only our own executables have a known package identity after Pi retires the
 * old sidecar. Never guess the owner of an arbitrary saved resource. */
function selectedRuntime(parent: string): string | undefined {
  const matches: string[] = [];
  const siblings = fs.readdirSync(parent, { withFileTypes: true });
  for (const sibling of siblings) {
    if (!sibling.isSymbolicLink()) {
      continue;
    }
    const live = path.join(parent, sibling.name);
    const target = selectedCheckout(live);
    if (target === undefined) {
      continue;
    }
    try {
      const manifest: unknown = JSON.parse(
        fs.readFileSync(path.join(target, "package.json"), "utf8"),
      );
      if (isRecord(manifest) && manifest.name === "@fitchmultz/pi-subagents") {
        matches.push(live);
      }
    } catch {
      // A sibling may disappear or be unrelated to Pi.
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** A retired, edited checkout may still exist after Pi removes its stamp. */
function retiredSelector(dir: string, filePath: string): string | undefined {
  if (fs.existsSync(filePath) && fs.existsSync(path.join(`${dir}.state`, "stamp"))) {
    return undefined;
  }
  const parent = path.dirname(dir);
  return fs.existsSync(parent) ? selectedRuntime(parent) : undefined;
}

function localManagedGitPath(filePath: string, runtime: boolean): string {
  const dir = checkout(filePath);
  if (dir === undefined) {
    return filePath;
  }
  const owner = (dir === runningCheckout ? runningSelector : undefined) ?? managedSelector(dir);
  if (owner !== undefined) {
    // pi remove leaves a pinned checkout usable. Never switch it to another install.
    return selectedCheckout(owner) === undefined
      ? filePath
      : path.join(owner, filePath.slice(dir.length));
  }
  const live = runtime ? retiredSelector(dir, filePath) : undefined;
  return live === undefined ? filePath : path.join(live, filePath.slice(dir.length));
}

/** Fitch Pi pins the importing process to a checkout. New processes need its live selector. */
export function stableManagedGitPath(filePath: string, runtime = false): string {
  if (typeof resolveGitPackagePath === "function") {
    const resolved: unknown = Reflect.apply(resolveGitPackagePath, undefined, [filePath]);
    if (typeof resolved === "string" && (resolved !== filePath || !runtime)) {
      return resolved;
    }
  }
  // A pruned runtime can outlive its sidecar and still have a known install.
  return localManagedGitPath(filePath, runtime);
}

export function resolveRuntimeModulePath(moduleUrl: string, relativeStem: string): string {
  const ext = fileURLToPath(moduleUrl).endsWith(".ts") ? ".ts" : ".js";
  return stableManagedGitPath(fileURLToPath(new URL(`${relativeStem}${ext}`, moduleUrl)), true);
}
