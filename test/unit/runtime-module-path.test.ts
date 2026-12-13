import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import {
  resolveRuntimeModulePath,
  stableManagedGitPath,
} from "../../src/shared/runtime-module-path.ts";

const paths = [
  ["agent/actor-spawn", "./runner", "agent/runner"],
  ["agent/host", "../index", "index"],
  ["agent/preflight", "./preflight", "agent/preflight"],
  ["agent/shell-command", "./shell", "agent/shell"],
  ["pi-intercom/broker/spawn", "./broker", "pi-intercom/broker/broker"],
] as const;

nodeTest("managed runtime paths follow the selector across a Git checkout swap", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "pi checkout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = join(root, ".pi-git-Ab12Cd");
  const state = `${old}.state`;
  const live = join(root, "pi-subagents");
  const file = join(old, "dist", "index.js");
  fs.mkdirSync(old);
  fs.mkdirSync(state);
  fs.mkdirSync(join(root, ".pi-git-Ef34Gh"));
  fs.symlinkSync(".pi-git-Ef34Gh", live, "dir");
  fs.writeFileSync(join(state, "owner"), "pi-subagents\n");
  assert.equal(stableManagedGitPath(file), file, "no stamp");
  fs.writeFileSync(join(state, "stamp"), "");
  assert.equal(stableManagedGitPath(file), join(live, "dist", "index.js"));
  for (const [moduleStem, relativeStem, targetStem] of paths) {
    const url = pathToFileURL(join(old, "dist", `${moduleStem}.js`)).href;
    assert.equal(
      resolveRuntimeModulePath(url, relativeStem),
      join(live, "dist", `${targetStem}.js`),
    );
  }
  for (const owner of ["", ".", "..", "missing", "./pi-subagents"]) {
    fs.writeFileSync(join(state, "owner"), owner);
    assert.equal(stableManagedGitPath(file), file);
  }
  fs.unlinkSync(join(state, "owner"));
  assert.equal(stableManagedGitPath(file), file, "no owner");
});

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
