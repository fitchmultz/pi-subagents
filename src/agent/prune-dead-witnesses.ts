import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pruneClosedShells, pruneParkingSnapshots } from "./process.ts";
import { launchAt } from "./storage.ts";

function directories(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((dir) => dir.isDirectory())
    .map((dir) => dir.name);
}

function pruneOwner(root: string, owner: string, apply: boolean) {
  const base = join(root, owner);
  let shells = 0;
  let snapshots = 0;
  for (const id of directories(base)) {
    try {
      if (lstatSync(join(base, id, "launch.json"), { throwIfNoEntry: false })?.isFile() !== true) {
        continue;
      }
      const launch = launchAt(base, id, owner);
      if (launch.rootId === id) {
        shells += pruneClosedShells(base, launch, apply);
        snapshots += pruneParkingSnapshots(base, launch, { apply });
      }
    } catch (error) {
      console.error(`Skipped ${join(base, id)}:`, error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  }
  return { shells, snapshots };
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
  let shells = 0;
  let snapshots = 0;
  for (const owner of directories(root)) {
    const counts = pruneOwner(root, owner, apply);
    shells += counts.shells;
    snapshots += counts.snapshots;
  }
  const verb = apply ? "Pruned" : "Would prune";
  console.log(`${verb} ${shells} dead shell witnesses.`);
  console.log(`${verb} ${snapshots} parking snapshots.`);
}
