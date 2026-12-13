import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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
    if (owner === "" || owner === "." || owner === ".." || owner !== path.basename(owner)) {
      return undefined;
    }
    const live = path.join(path.dirname(dir), owner);
    return fs.lstatSync(live, { throwIfNoEntry: false }) === undefined ? undefined : live;
  } catch {
    // Missing or unreadable checkout metadata cannot establish a selector.
    return undefined;
  }
}

/** Fitch Pi pins the importing process to a checkout. New processes need its live selector. */
export function stableManagedGitPath(filePath: string): string {
  if (!filePath.includes(".pi-git-")) {
    return filePath;
  }
  for (let dir = filePath; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!/^\.pi-git-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) {
      continue;
    }
    const live = managedSelector(dir);
    if (live !== undefined) {
      return path.join(live, filePath.slice(dir.length));
    }
  }
  return filePath;
}

export function resolveRuntimeModulePath(moduleUrl: string, relativeStem: string): string {
  const ext = fileURLToPath(moduleUrl).endsWith(".ts") ? ".ts" : ".js";
  return stableManagedGitPath(fileURLToPath(new URL(`${relativeStem}${ext}`, moduleUrl)));
}
