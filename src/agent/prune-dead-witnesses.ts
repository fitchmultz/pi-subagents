import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Launch } from "./contracts.ts";
import { pruneClosedShells, pruneParkingSnapshots } from "./process.ts";
import { exclusivePublication, launchAt } from "./storage.ts";

function directories(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((dir) => dir.isDirectory())
    .map((dir) => dir.name);
}

function pruneRoot(
  base: string,
  launch: Launch,
  apply: boolean,
): { shells: number; snapshots: number } {
  let shells = 0;
  let snapshots = 0;
  const target = join(base, launch.rootId);
  try {
    shells = pruneClosedShells(base, launch, apply);
  } catch (error) {
    console.error(
      `Skipped ${join(target, "shells")}:`,
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  }
  try {
    snapshots = pruneParkingSnapshots(base, launch, { apply });
  } catch (error) {
    console.error(`Skipped ${target} parking:`, error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
  return { shells, snapshots };
}

function pruneOwner(root: string, owner: string, apply: boolean) {
  const base = join(root, owner);
  let shells = 0;
  let snapshots = 0;
  const unresolved = new Set<string>();
  const successors = new Map<string, Launch>();
  for (const id of directories(base)) {
    try {
      const launchFile = join(base, id, "launch.json");
      const stat = lstatSync(launchFile, { throwIfNoEntry: false });
      if (stat === undefined) {
        unresolved.add(id);
        continue;
      }
      if (!stat.isFile() && exclusivePublication(launchFile) === undefined) {
        throw new Error("Unsafe or non-file launch.json.");
      }
      const launch = launchAt(base, id, owner);
      if (launch.rootId === id) {
        const counts = pruneRoot(base, launch, apply);
        shells += counts.shells;
        snapshots += counts.snapshots;
      } else if (!successors.has(launch.rootId)) {
        successors.set(launch.rootId, launch);
      }
    } catch (error) {
      unresolved.add(id);
      console.error(`Skipped ${join(base, id)}:`, error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  }
  for (const id of unresolved) {
    const successor = successors.get(id);
    if (successor === undefined) {
      continue;
    }
    const counts = pruneRoot(base, successor, apply);
    shells += counts.shells;
    snapshots += counts.snapshots;
  }
  return { shells, snapshots };
}

const usage =
  "Usage: node prune-dead-witnesses.js (--dry-run | --apply) --root <agent-runs directory>";
function main(): void {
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
    console.error(usage);
    process.exitCode = 1;
  } else {
    const root = resolve(values.root);
    let shells = 0;
    let snapshots = 0;
    for (const owner of directories(root)) {
      try {
        const counts = pruneOwner(root, owner, apply);
        shells += counts.shells;
        snapshots += counts.snapshots;
      } catch (error) {
        console.error(
          `Skipped ${join(root, owner)}:`,
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      }
    }
    const verb = apply ? "Pruned" : "Would prune";
    console.log(`${verb} ${shells} dead shell witnesses.`);
    console.log(`${verb} ${snapshots} parking snapshots.`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(usage);
  process.exitCode = 1;
}
