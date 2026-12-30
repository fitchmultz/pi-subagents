import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
  resolveRuntimeModulePath,
  stableManagedGitPath,
} from "../../src/shared/runtime-module-path.ts";
import { selectWorkerSDK } from "../../src/agent/host.ts";
import { withRuntime } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";

const paths = [
  ["agent/actor-spawn", "./runner", "agent/runner"],
  ["agent/host", "../index", "index"],
  ["agent/preflight", "./preflight", "agent/preflight"],
  ["agent/shell-command", "./shell", "agent/shell"],
  ["pi-intercom/broker/spawn", "./broker", "pi-intercom/broker/broker"],
] as const;

nodeTest("worker runtime paths follow the selector across a Git checkout swap", async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "pi checkout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = join(root, ".pi-git-Ab12Cd");
  const state = `${old}.state`;
  const live = join(root, "pi-subagents");
  const file = join(old, "dist", "index.js");
  fs.mkdirSync(old);
  fs.mkdirSync(state);
  install(root, "pi-subagents", ".pi-git-Ef34Gh");
  fs.writeFileSync(join(state, "owner"), "pi-subagents\n");
  assert.equal(stableManagedGitPath(file), file, "standalone bridges require a stamp");
  fs.writeFileSync(join(state, "stamp"), "");
  assert.equal(stableManagedGitPath(file), join(live, "dist", "index.js"));
  fs.unlinkSync(join(state, "stamp"));
  fs.writeFileSync(join(state, "owner"), "pi-subagents");
  t.mock.property(process, "env", { ...process.env });
  delete process.env.PI_PACKAGE_DIR;
  await selectWorkerSDK(codingAgent.getPackageDir()).load();
  // Fitch Pi can resolve from the owner alone. Official Pi still needs the local stamp.
  const native = typeof Reflect.get(codingAgent, "resolveGitPackagePath") === "function";
  assert.equal(stableManagedGitPath(file), native ? join(live, "dist", "index.js") : file);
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

function install(root: string, owner: string, generation: string, name = "pi-subagents") {
  const selected = join(root, generation);
  fs.mkdirSync(`${selected}.state`);
  fs.writeFileSync(`${selected}.state/owner`, owner);
  fs.writeFileSync(`${selected}.state/stamp`, "");
  fs.mkdirSync(selected);
  fs.writeFileSync(join(selected, "package.json"), JSON.stringify({ name: `@fitchmultz/${name}` }));
  fs.symlinkSync(generation, join(root, owner), "dir");
  return selected;
}

for (const [action, owner, sibling] of [
  ["update", "pi-subagents-preview", "pi-subagents"],
  ["remove", "pi-subagents", "pi-subagents-preview"],
] as const) {
  nodeTest(`a running bridge keeps its own install across pi ${action}`, (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-preview-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = resolve(import.meta.dirname, "../..");
    install(root, sibling, ".pi-git-Xx1234");
    const old = install(root, owner, ".pi-git-Ab12Cd");
    fs.cpSync(join(repo, "dist"), join(old, "dist"), { recursive: true });
    fs.symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    const alias = join(root, "alias");
    fs.symlinkSync(root, alias, "dir");
    const probe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import {pathToFileURL} from "node:url";
import {basename, join} from "node:path";
const [root, old, action, owner] = process.argv.slice(1);
const spawn = await import(pathToFileURL(join(old, "dist/pi-intercom/broker/spawn.js")));
const runtime = await import(pathToFileURL(join(old, "dist/shared/runtime-module-path.js")));
const live = join(root, owner);
const moduleUrl = pathToFileURL(join(old, "dist/agent/actor-spawn.js")).href;
const aliasDir = join(root, "alias", basename(old));
const aliasModule = pathToFileURL(join(aliasDir, "dist/agent/actor-spawn.js")).href;
function expectInstall(dir) {
  assert.equal(spawn.getBrokerSpawnOptions().cwd, dir);
  assert.equal(runtime.resolveRuntimeModulePath(moduleUrl, "./runner"), join(dir, "dist/agent/runner.js"));
}
expectInstall(live);
fs.unlinkSync(live);
if (action === "remove") {
  expectInstall(old);
  assert.equal(runtime.resolveRuntimeModulePath(aliasModule, "./runner"),
    join(aliasDir, "dist/agent/runner.js"));
  // A valid sibling checkout under the wrong owner is not a replacement.
  fs.symlinkSync(".pi-git-Xx1234", live, "dir");
  expectInstall(old);
} else {
  const next = ".pi-git-Pr1234";
  fs.renameSync(old, join(root, next));
  fs.renameSync(old + ".state", join(root, next + ".state"));
  fs.symlinkSync(next, live, "dir");
  expectInstall(live);
  assert.equal(runtime.resolveRuntimeModulePath(aliasModule, "./runner"), join(live, "dist/agent/runner.js"));
}
`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probe, root, old, action, owner],
      {
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
  });
}

nodeTest("a legacy runtime without a sidecar follows only a unique matching install", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-pruned-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = resolve(import.meta.dirname, "../..");
  const old = join(root, ".pi-git-Ab12Cd");
  const entry = join(old, "dist/index.js");
  const live = join(root, "pi-subagents");
  fs.cpSync(join(repo, "dist"), join(old, "dist"), { recursive: true });
  fs.symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
  install(root, "other", ".pi-git-Xx1234", "other");
  assert.equal(stableManagedGitPath(entry, true), entry);
  const selected = install(root, "pi-subagents", ".pi-git-Ef34Gh");
  fs.symlinkSync(join(repo, "dist"), join(selected, "dist"), "dir");
  fs.mkdirSync(`${old}.state`);
  fs.writeFileSync(join(`${old}.state`, "stamp"), "");
  assert.equal(
    stableManagedGitPath(entry, true),
    entry,
    "a missing owner alone does not prove retirement",
  );
  fs.unlinkSync(join(`${old}.state`, "stamp"));
  fs.writeFileSync(join(`${old}.state`, "extra"), "");
  // A dirty checkout (even with unknown sidecar contents) is no longer a managed generation once stamp is removed.
  assert.equal(withRuntime({ ...usageLaunch("unused"), entry }).entry, join(live, "dist/index.js"));
  const readdir = fs.readdirSync;
  const unknownType = t.mock.method(fs, "readdirSync", () =>
    readdir(root, { withFileTypes: true }).map((dirent) =>
      Object.assign(dirent, {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isFIFO: () => false,
        isSocket: () => false,
      }),
    ),
  );
  syncBuiltinESMExports();
  try {
    assert.equal(stableManagedGitPath(entry, true), join(live, "dist", "index.js"));
  } finally {
    unknownType.mock.restore();
    syncBuiltinESMExports();
  }
  fs.rmSync(`${old}.state`, { recursive: true });
  const probe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import {pathToFileURL} from "node:url";
const [old, live] = process.argv.slice(1);
const spawn = await import(pathToFileURL(old + "/dist/pi-intercom/broker/spawn.js"));
fs.rmSync(old, { recursive: true });
assert.equal(spawn.getBrokerSpawnOptions().cwd, live);
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe, old, live], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  for (const [moduleStem, relativeStem, targetStem] of paths) {
    const url = pathToFileURL(join(old, "dist", `${moduleStem}.js`)).href;
    assert.equal(
      resolveRuntimeModulePath(url, relativeStem),
      join(live, "dist", `${targetStem}.js`),
    );
  }
  assert.equal(stableManagedGitPath(entry), entry, "unknown saved resources must not be guessed");
  install(root, "pi-subagents-preview", ".pi-git-Pr1234");
  assert.equal(stableManagedGitPath(entry, true), entry, "two matching selectors are ambiguous");
  const moduleUrl = pathToFileURL(join(old, "dist/agent/actor-spawn.js")).href;
  assert.equal(resolveRuntimeModulePath(moduleUrl, "./runner"), join(old, "dist/agent/runner.js"));

  const missingParentEntry = join(root, "gone-parent", ".pi-git-Ab12Cd", "dist", "index.js");
  assert.equal(stableManagedGitPath(missingParentEntry, true), missingParentEntry);

  const fileAncestor = join(root, "regular-file");
  fs.writeFileSync(fileAncestor, "not a directory");
  const notDirEntry = join(fileAncestor, ".pi-git-Ab12Cd", "dist", "index.js");
  assert.equal(stableManagedGitPath(notDirEntry, true), notDirEntry);

  const lockedParent = join(root, "locked-parent");
  fs.mkdirSync(lockedParent);
  const lockedEntry = join(lockedParent, ".pi-git-Ab12Cd", "dist", "index.js");
  const realReaddirSync = fs.readdirSync;
  for (const code of ["EACCES", "EPERM"] as const) {
    const mocked = t.mock.method(fs, "readdirSync", (target: fs.PathLike) => {
      if (String(target) === lockedParent) {
        throw Object.assign(new Error(code), { code });
      }
      return realReaddirSync(target);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(stableManagedGitPath(lockedEntry, true), lockedEntry);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  }

  const loopA = join(root, "loop-a");
  const loopB = join(root, "loop-b");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const loopEntry = join(loopA, ".pi-git-Ab12Cd", "dist", "index.js");
  assert.equal(stableManagedGitPath(loopEntry, true), loopEntry);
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
