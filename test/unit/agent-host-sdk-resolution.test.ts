import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import defaultFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { pathToFileURL } from "node:url";
import { loadSDK, rememberSDK, selectWorkerSDK } from "../../src/agent/host.ts";
import { createFakePackage } from "../support/host-sdk-package-fixture.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function manifest(exports?: Record<string, unknown> | null): string {
  return JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", exports });
}

nodeDescribe("loadSDK", () => {
  nodeIt(
    "selects exports['./sdk'] natively for string and { types, import, default } targets",
    async (t) => {
      const manifests = [
        {
          name: "string target",
          exports: { ".": "./dist/index.js", "./sdk": "./dist/bundle/index.js" },
        },
        {
          name: "types + import + default object",
          exports: {
            ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
            "./sdk": {
              types: "./dist/index.d.ts",
              import: "./dist/bundle/index.js",
              default: "./dist/bundle/index.js",
            },
          },
        },
      ];

      for (const entry of manifests) {
        const pkgRoot = createFakePackage(t, manifest(entry.exports), { includeBundle: true });
        const sdk = await loadSDK(pkgRoot);
        assert.equal(Reflect.get(sdk, "source"), "bundled-sdk", entry.name);
      }
    },
  );

  nodeIt(
    "falls back to dist/index.js when exports['./sdk'] is absent, invalid, or unsafe",
    async (t) => {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sdk-outside-"));
      t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
      const outsideFile = path.join(outsideDir, "outside.js");
      fs.writeFileSync(outsideFile, 'export const source = "escaped-outside";\n');

      for (const [label, exports] of [
        [
          "absent ./sdk (official Pi)",
          { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        ],
        ["non-object exports", null],
        ["missing target file", { "./sdk": "./dist/bundle/missing.js" }],
        ["relative path traversal", { "./sdk": "../outside.js" }],
        ["dot-slash path traversal", { "./sdk": "./dist/../../outside.js" }],
        ["absolute path target", { "./sdk": outsideFile }],
        ["directory target", { "./sdk": "./dist" }],
      ] as const) {
        const pkgRoot = createFakePackage(t, manifest(exports));
        fs.copyFileSync(outsideFile, path.join(path.dirname(pkgRoot), "outside.js"));
        const sdk = await loadSDK(pkgRoot);
        assert.equal(Reflect.get(sdk, "source"), "unbundled-index", label);
      }

      const escapedFallback = createFakePackage(t, manifest());
      const fallback = path.join(escapedFallback, "dist/index.js");
      fs.unlinkSync(fallback);
      fs.symlinkSync(outsideFile, fallback);
      await assert.rejects(loadSDK(escapedFallback), /outside its package/u);
    },
  );

  nodeIt(
    "does not escape into an ancestor node_modules ./sdk when the selected root lacks exports",
    async (t) => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sdk-ancestor-"));
      t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
      const ancestorPkg = path.join(parent, "node_modules", "@earendil-works", "pi-coding-agent");
      fs.mkdirSync(path.join(ancestorPkg, "dist", "bundle"), { recursive: true });
      fs.writeFileSync(
        path.join(ancestorPkg, "package.json"),
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./sdk": "./dist/bundle/index.js" },
        }),
      );
      fs.writeFileSync(
        path.join(ancestorPkg, "dist", "bundle", "index.js"),
        'export const source = "ancestor-bundled-sdk";\n',
      );

      const selected = path.join(parent, "selected-sdk");
      fs.mkdirSync(path.join(selected, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(selected, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      fs.writeFileSync(
        path.join(selected, "dist", "index.js"),
        'export const source = "selected-unbundled-index";\n',
      );

      const sdk = await loadSDK(selected);
      assert.equal(Reflect.get(sdk, "source"), "selected-unbundled-index");
    },
  );

  nodeIt("a worker binds assets and imports to one release even if the selector moves", (t) => {
    const pkg = JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" });
    const first = createFakePackage(t, pkg);
    const second = createFakePackage(t, pkg);
    const companion = path.join(second, "node_modules/@earendil-works/pi-ai");
    fs.mkdirSync(path.join(companion, "dist"), { recursive: true });
    fs.writeFileSync(path.join(companion, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(companion, "dist/index.js"), 'export const source = "second";');
    const selector = path.join(path.dirname(first), "selected");
    fs.symlinkSync(first, selector, "dir");
    fs.writeFileSync(
      path.join(first, "dist/index.js"),
      "export const atImport = process.env.PI_PACKAGE_DIR;",
    );
    const probe = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import { loadHostAI, loadSDK, selectWorkerSDK } from "./src/agent/host.ts";
const [selector, first, second] = process.argv.slice(1);
process.env.PI_PACKAGE_DIR = selector;
await loadSDK(second);
assert.equal(process.env.PI_PACKAGE_DIR, selector, "parent imports leave the override alone");
const worker = selectWorkerSDK(first + "-pruned");
assert.equal(worker.root, fs.realpathSync(first));
fs.unlinkSync(selector);
fs.symlinkSync(second, selector, "dir");
assert.equal((await worker.load()).atImport, worker.root);
assert.equal(process.env.PI_PACKAGE_DIR, worker.root);
// Like a bundled SDK, publish the host module only after the worker has loaded.
registerHooks({
  resolve(id, context, next) {
    return id === "@earendil-works/pi-ai"
      ? { url: "pi-virtual:worker-ai", shortCircuit: true }
      : next(id, context);
  },
  load(url, context, next) {
    return url === "pi-virtual:worker-ai"
      ? { format: "module", source: "export const source = 'worker';", shortCircuit: true }
      : next(url, context);
  },
});
assert.equal((await loadHostAI(worker.root)).source, "worker");
assert.equal((await loadHostAI(second)).source, "second");
const next = selectWorkerSDK(selector);
fs.rmSync(second, { recursive: true });
await assert.rejects(next.load(), /Not a Pi SDK package/);
`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probe, selector, first, second],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30000 },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  nodeIt("only a previously verified SDK override can recover after deletion", (t) => {
    const installed = createFakePackage(
      t,
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
    );
    const boot = path.join(path.dirname(installed), "boot-sdk");
    fs.symlinkSync(installed, boot, "dir");
    const probe = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { packageRoot, loadSDK, rememberSDK } from "./src/agent/host.ts";
const [installed, boot] = process.argv.slice(1);
fs.unlinkSync(boot);
const afterBoot = packageRoot();
delete process.env.PI_PACKAGE_DIR;
const available = packageRoot();
assert.equal(afterBoot, available);
const removed = installed + "-pruned";
process.env.PI_PACKAGE_DIR = removed;
assert.throws(packageRoot, {message: "PI_PACKAGE_DIR is not a Pi SDK."});
const fresh = await import("./src/agent/host.ts?fresh");
assert.throws(fresh.packageRoot, {message: "PI_PACKAGE_DIR is not a Pi SDK."});
fs.symlinkSync(installed, removed, "dir");
assert.equal(packageRoot(), removed);
fs.unlinkSync(removed);
assert.equal(packageRoot(), available);
fs.mkdirSync(removed);
assert.throws(packageRoot, /not a Pi SDK/);
fs.rmdirSync(removed);
delete process.env.PI_PACKAGE_DIR;
rememberSDK({getPackageDir: () => removed});
assert.equal((await loadSDK(installed)).source, "unbundled-index");
`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probe, installed, boot],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PI_PACKAGE_DIR: boot },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  nodeIt("awaits an in-flight rememberSDK() promise instead of racing into diskSDK", async (t) => {
    const pkgRoot = createFakePackage(
      t,
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        type: "module",
        exports: { "./sdk": "./dist/bundle/index.js" },
      }),
      { includeBundle: true },
    );
    const previousDir = process.env["PI_PACKAGE_DIR"];
    t.after(() => {
      if (previousDir !== undefined) {
        process.env["PI_PACKAGE_DIR"] = previousDir;
      } else {
        delete process.env["PI_PACKAGE_DIR"];
      }
    });
    process.env["PI_PACKAGE_DIR"] = pkgRoot;
    const baseSdk = await loadSDK(pkgRoot);
    delete process.env["PI_PACKAGE_DIR"];
    const wrapped = { ...baseSdk, getPackageDir: () => pkgRoot };
    const deferred = Promise.withResolvers<typeof baseSdk>();
    rememberSDK(deferred.promise);
    const pendingLoad = loadSDK(pkgRoot);
    deferred.resolve(wrapped);
    assert.equal(await pendingLoad, wrapped);
  });

  nodeIt(
    "uses a valid remembered SDK root in packageRoot() only when PI_PACKAGE_DIR is unset and argv[1] is non-Pi",
    (t) => {
      const remembered = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      const explicit = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      const entry = path.join(path.dirname(remembered), "embedded-host.mjs");
      const hostUrl = pathToFileURL(path.join(REPO_ROOT, "src/agent/host.ts")).href;
      fs.writeFileSync(
        entry,
        `import assert from "node:assert/strict";
import * as fs from "node:fs";
import { packageRoot, rememberSDK } from ${JSON.stringify(hostUrl)};
const [remembered, explicit] = process.argv.slice(2);
delete process.env.PI_PACKAGE_DIR;
const fallback = packageRoot();
rememberSDK({ getPackageDir: () => remembered });
assert.equal(packageRoot(), remembered);
process.env.PI_PACKAGE_DIR = explicit;
assert.equal(packageRoot(), explicit);
delete process.env.PI_PACKAGE_DIR;
fs.rmSync(remembered, { recursive: true, force: true });
assert.equal(packageRoot(), fallback);
`,
      );
      const result = spawnSync(process.execPath, [entry, remembered, explicit], {
        cwd: REPO_ROOT,
        env: { ...process.env, PI_PACKAGE_DIR: "" },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    },
  );

  nodeIt(
    "SDK loading observes upgrades across lazy boundaries and keeps the initial release pinned",
    async (t) => {
      const prevOverride = process.env["PI_PACKAGE_DIR"];
      t.after(() => {
        if (prevOverride === undefined) {
          delete process.env["PI_PACKAGE_DIR"];
        } else {
          process.env["PI_PACKAGE_DIR"] = prevOverride;
        }
      });

      // 1) An in-place upgrade between selectWorkerSDK() and load() must read the fresh manifest.
      const workerPkg = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      fs.writeFileSync(
        path.join(workerPkg, "dist", "bundle", "headless.js"),
        'export const source = "upgraded-headless";\n',
      );
      const worker = selectWorkerSDK(workerPkg);
      fs.writeFileSync(
        path.join(workerPkg, "package.json"),
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./headless": "./dist/bundle/headless.js" },
        }),
      );
      const workerSdk = await worker.load();
      assert.equal(
        Reflect.get(workerSdk, "source"),
        "upgraded-headless",
        "selectWorkerSDK().load() must not reuse a stale manifest across the lazy boundary",
      );

      // 2) An in-place upgrade while loadSDK() awaits pendingSDK must read the fresh manifest.
      const pendingPkg = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
        { includeBundle: true },
      );
      delete process.env["PI_PACKAGE_DIR"];
      const deferred = Promise.withResolvers<Awaited<ReturnType<typeof loadSDK>>>();
      rememberSDK(deferred.promise);
      const loadPromise = loadSDK(pendingPkg);
      fs.writeFileSync(
        path.join(pendingPkg, "package.json"),
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./sdk": "./dist/bundle/index.js" },
        }),
      );
      deferred.reject(new Error("preload unavailable"));
      const loadedAfterPending = await loadPromise;
      assert.equal(
        Reflect.get(loadedAfterPending, "source"),
        "bundled-sdk",
        "loadSDK() must read package.json after awaiting pendingSDK",
      );

      // 3) Retargeting a selector symlink while loadSDK() awaits pendingSDK must stay pinned to the initial release.
      const initialRelease = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./sdk": "./dist/bundle/index.js" },
        }),
        { includeBundle: true },
      );
      fs.writeFileSync(
        path.join(initialRelease, "dist", "bundle", "index.js"),
        'export const source = "initial-pinned-release";\n',
      );
      const switchedRelease = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      fs.writeFileSync(
        path.join(switchedRelease, "dist", "index.js"),
        'export const source = "switched-release";\n',
      );
      const preloadSelector = path.join(path.dirname(initialRelease), "preload-selector");
      fs.symlinkSync(initialRelease, preloadSelector, "dir");
      const deferredPin = Promise.withResolvers<Awaited<ReturnType<typeof loadSDK>>>();
      rememberSDK(deferredPin.promise);
      const pinnedLoadPromise = loadSDK(preloadSelector);
      fs.unlinkSync(preloadSelector);
      fs.symlinkSync(switchedRelease, preloadSelector, "dir");
      deferredPin.reject(new Error("preload unavailable"));
      const loadedPinned = await pinnedLoadPromise;
      assert.equal(
        Reflect.get(loadedPinned, "source"),
        "initial-pinned-release",
        "loadSDK() must pin canonical release root before awaiting pendingSDK",
      );
    },
  );

  nodeIt(
    "resolves realpath before reading package.json so a racing symlink switch never mixes release manifest and files",
    async (t) => {
      const official = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      fs.writeFileSync(
        path.join(official, "dist", "index.js"),
        'export const source = "official-index";\n',
      );
      const fork = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./headless": "./dist/bundle/headless.js" },
        }),
      );
      fs.writeFileSync(
        path.join(fork, "dist", "index.js"),
        'export const source = "fork-index";\n',
      );
      fs.writeFileSync(
        path.join(fork, "dist", "bundle", "headless.js"),
        'export const source = "fork-headless";\n',
      );
      const selector = path.join(path.dirname(official), "active-sdk");
      fs.symlinkSync(official, selector, "dir");

      const originalReadFileSync = defaultFs.readFileSync;
      let switched = false;
      const readMock = t.mock.method(
        defaultFs,
        "readFileSync",
        (...args: Parameters<typeof defaultFs.readFileSync>) => {
          const target = String(args[0]);
          const content = originalReadFileSync.apply(defaultFs, args);
          if (!switched && target.endsWith("package.json")) {
            switched = true;
            fs.unlinkSync(selector);
            fs.symlinkSync(fork, selector, "dir");
          }
          return content;
        },
      );
      syncBuiltinESMExports();
      const prevOverride = process.env["PI_PACKAGE_DIR"];
      t.after(() => {
        readMock.mock.restore();
        syncBuiltinESMExports();
        if (prevOverride === undefined) {
          delete process.env["PI_PACKAGE_DIR"];
        } else {
          process.env["PI_PACKAGE_DIR"] = prevOverride;
        }
      });

      const worker = selectWorkerSDK(selector);
      assert.equal(switched, true);
      assert.equal(
        worker.root,
        fs.realpathSync(official),
        "realpathSync must bind to the release before package.json is read",
      );
      const sdk = await worker.load();
      assert.equal(
        Reflect.get(sdk, "source"),
        "official-index",
        "manifest and loaded module must belong to the exact same release",
      );
    },
  );
});
