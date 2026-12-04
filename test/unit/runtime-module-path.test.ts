import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { resolveRuntimeModulePath } from "../../src/shared/runtime-module-path.ts";

const paths = [
  ["agent/actor-spawn", "./runner", "agent/runner"],
  ["agent/host", "../index", "index"],
  ["agent/process", "./shell", "agent/shell"],
  ["pi-intercom/broker/spawn", "./broker", "pi-intercom/broker/broker"],
] as const;

for (const [directory, ext] of [
  ["src", ".ts"],
  ["dist", ".js"],
] as const) {
  const root = resolve("fixture checkout", directory);
  for (const suffix of ["", "?piReload=1", "#hash", "?piReload=1#hash"]) {
    const label = suffix === "" ? "a plain file URL" : suffix;
    nodeTest(`resolves ${ext} runtime entries with ${label}`, () => {
      for (const [moduleStem, relativeStem, targetStem] of paths) {
        const moduleUrl = pathToFileURL(join(root, `${moduleStem}${ext}`)).href + suffix;
        assert.equal(
          resolveRuntimeModulePath(moduleUrl, relativeStem),
          join(root, `${targetStem}${ext}`),
        );
      }
    });
  }
}
