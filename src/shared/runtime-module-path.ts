import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "./unknown.ts";

const generation = /^\.pi-git-[a-zA-Z0-9]{6}$/;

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
    const live = path.join(path.dirname(dir), owner);
    const selected = path.resolve(path.dirname(dir), fs.readlinkSync(live));
    return path.dirname(selected) === path.dirname(dir) && generation.test(path.basename(selected))
      ? live
      : undefined;
  } catch {
    // Missing or unreadable checkout metadata cannot establish a selector.
    return undefined;
  }
}

// Standalone bridges have no Pi reader pin. Remember the selector (not its
// current target) while this module's own checkout still has its sidecar.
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
    try {
      const target = path.resolve(parent, fs.readlinkSync(live));
      if (
        path.dirname(target) !== parent ||
        !generation.test(path.basename(target)) ||
        managedSelector(target) !== live
      ) {
        continue;
      }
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

/** Fitch Pi pins the importing process to a checkout. New processes need its live selector. */
export function stableManagedGitPath(filePath: string, runtime = false): string {
  const dir = checkout(filePath);
  if (dir === undefined) {
    return filePath;
  }
  const parent = path.dirname(dir);
  const live =
    (dir === runningCheckout ? runningSelector : undefined) ??
    managedSelector(dir) ??
    (runtime && fs.existsSync(parent) ? selectedRuntime(parent) : undefined);
  return live === undefined ? filePath : path.join(live, filePath.slice(dir.length));
}

export function resolveRuntimeModulePath(moduleUrl: string, relativeStem: string): string {
  const ext = fileURLToPath(moduleUrl).endsWith(".ts") ? ".ts" : ".js";
  return stableManagedGitPath(fileURLToPath(new URL(`${relativeStem}${ext}`, moduleUrl)), true);
}
