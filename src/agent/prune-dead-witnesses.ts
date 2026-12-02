import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pruneClosedShells } from "./process.ts";
import { launchAt } from "./storage.ts";

function directories(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((dir) => dir.isDirectory())
    .map((dir) => dir.name);
}

function pruneOwner(root: string, owner: string, apply: boolean): number {
  const base = join(root, owner);
  let count = 0;
  for (const id of directories(base)) {
    if (lstatSync(join(base, id, "shells"), { throwIfNoEntry: false })?.isDirectory() !== true) {
      continue;
    }
    try {
      const launch = launchAt(base, id, owner);
      if (launch.rootId === id) {
        count += pruneClosedShells(base, launch, apply);
      }
    } catch (error) {
      console.error(`Skipped ${join(base, id)}:`, error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  }
  return count;
}

const usage =
  "Usage: node prune-dead-witnesses.js (--dry-run | --apply) --root <agent-runs directory>";
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    "dry-run": { type: "boolean" },
    apply: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const apply = values.apply === true;
if (values.help === true) {
  console.log(usage);
} else if (
  values.root === undefined ||
  values.root === "" ||
  (values["dry-run"] === true) === apply
) {
  throw new Error(usage);
} else {
  const root = resolve(values.root);
  let count = 0;
  for (const owner of directories(root)) {
    count += pruneOwner(root, owner, apply);
  }
  console.log(`${apply ? "Pruned" : "Would prune"} ${count} dead shell witnesses.`);
}
