import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../src/shared/unknown.ts";

// PI_PACKAGE_DIR can change in a child. Keep the preloaded host fixed.
const forkDir = process.env["PI_FORK_DIR"];
assert.ok(
  forkDir !== undefined && forkDir !== "",
  "PI_FORK_DIR must select a built Fitch Pi package",
);
const siblings = dirname(forkDir);
/** @type {Map<string, string>} */
const cohort = new Map();
const scope = "@earendil-works/pi-";
for (const entry of readdirSync(siblings, { withFileTypes: true })) {
  if (!entry.isDirectory() && !entry.isSymbolicLink()) {
    continue;
  }
  const manifest = join(siblings, entry.name, "package.json");
  if (!existsSync(manifest)) {
    continue;
  }
  /** @type {unknown} */
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (isRecord(pkg) && typeof pkg["name"] === "string" && pkg["name"].startsWith(scope)) {
    cohort.set(pkg["name"], pathToFileURL(manifest).href);
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(scope)) {
      // Use the fork package's own exports, including conditions and subpaths.
      const parentURL = cohort.get(specifier.split("/", 2).join("/"));
      return nextResolve(specifier, parentURL === undefined ? context : { ...context, parentURL });
    }
    if (specifier === "typebox" || specifier.startsWith("typebox/")) {
      const parentURL = cohort.get("@earendil-works/pi-coding-agent");
      return nextResolve(specifier, parentURL === undefined ? context : { ...context, parentURL });
    }
    return nextResolve(specifier, context);
  },
});
