import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import defaultFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compilerInvocation } from "../../scripts/typescript.mjs";
import * as hostModule from "../../src/agent/host.ts";
import { loadSDK, rememberSDK, selectWorkerSDK } from "../../src/agent/host.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function createFakePackage(
  t: TestContext,
  manifestContent: string | undefined,
  options?: { readonly includeBundle?: boolean },
): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sdk-loader-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const pkgRoot = path.join(parent, "pkg");
  fs.mkdirSync(path.join(pkgRoot, "dist", "bundle"), { recursive: true });
  if (manifestContent !== undefined) {
    fs.writeFileSync(path.join(pkgRoot, "package.json"), manifestContent);
  }
  fs.writeFileSync(
    path.join(pkgRoot, "dist", "index.js"),
    'export const source = "unbundled-index";\n',
  );
  if (options?.includeBundle === true) {
    fs.writeFileSync(
      path.join(pkgRoot, "dist", "bundle", "index.js"),
      'export const source = "bundled-sdk";\n',
    );
  }
  return pkgRoot;
}

nodeDescribe("loadSDK", () => {
  nodeIt("workers prefer ./headless, then ./sdk, while the viewer keeps the full SDK", (t) => {
    const host = (exports: Record<string, unknown>) =>
      createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", exports }),
        { includeBundle: true },
      );
    const sdk = { "./sdk": "./dist/bundle/index.js" };
    const full = host(sdk);
    const headless = host({ ...sdk, "./headless": { import: "./dist/bundle/headless.js" } });
    fs.writeFileSync(
      path.join(headless, "dist/bundle/headless.js"),
      `export const source = "headless";
       export const parseReplyBlock = draft => draft === "native draft" ? {quote:"Source only",reply:"Owner answer"} : null;
       export const getPackageDir = () => ${JSON.stringify(fs.realpathSync(headless))};`,
    );
    const probe = `
import assert from "node:assert/strict";
import { loadSDK, parseOwnerInputs, selectWorkerSDK } from "./src/agent/host.ts";
const [full, headless] = process.argv.slice(1);
assert.equal((await selectWorkerSDK(headless).load()).source, "headless");
const requests = () => Array.from(parseOwnerInputs("native draft"), ({ request }) => request);
assert.deepEqual(requests(), [""]);
assert.equal((await loadSDK(headless)).source, "bundled-sdk");
delete process.env.PI_PACKAGE_DIR;
assert.equal((await loadSDK(headless)).source, "bundled-sdk", "workers never prime the viewer cache");
assert.equal((await selectWorkerSDK(full).load()).source, "bundled-sdk");
assert.deepEqual(requests(), ["native draft"]);
`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probe, full, headless],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
  });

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
        const pkgRoot = createFakePackage(
          t,
          JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: entry.exports,
          }),
          { includeBundle: true },
        );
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

      const cases: readonly {
        readonly label: string;
        readonly manifest: string | undefined;
      }[] = [
        {
          label: "absent ./sdk (Vanilla Pi)",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
          }),
        },
        {
          label: "non-object exports",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: null,
          }),
        },
        {
          label: "missing target file",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { "./sdk": "./dist/bundle/missing.js" },
          }),
        },
        {
          label: "relative path traversal with ../",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { "./sdk": "../outside.js" },
          }),
        },
        {
          label: "dot-slash path traversal",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { "./sdk": "./dist/../../outside.js" },
          }),
        },
        {
          label: "absolute path target",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { "./sdk": outsideFile },
          }),
        },
        {
          label: "directory target",
          manifest: JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            type: "module",
            exports: { "./sdk": "./dist" },
          }),
        },
      ];

      for (const item of cases) {
        const pkgRoot = createFakePackage(t, item.manifest);
        fs.writeFileSync(
          path.join(path.dirname(pkgRoot), "outside.js"),
          'export const source = "escaped-relative";\n',
        );
        const sdk = await loadSDK(pkgRoot);
        assert.equal(Reflect.get(sdk, "source"), "unbundled-index", item.label);
      }

      const escapedFallback = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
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
    const manifest = JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" });
    const first = createFakePackage(t, manifest);
    const second = createFakePackage(t, manifest);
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
    const raced = await Promise.race([
      pendingLoad.then(() => "resolved" as const),
      new Promise<"pending">((resolve) => {
        setTimeout(() => resolve("pending"), 25);
      }),
    ]);
    assert.equal(raced, "pending", "loadSDK must await in-flight rememberSDK before diskSDK");
    deferred.resolve(wrapped);
    assert.equal(await pendingLoad, wrapped);

    // Failed preload falls back cleanly to explicit disk/specifier resolution.
    const fallbackRoot = createFakePackage(
      t,
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        type: "module",
        exports: { "./sdk": "./dist/bundle/index.js" },
      }),
      { includeBundle: true },
    );
    rememberSDK(Promise.reject(new Error("simulated preload failure")));
    const fallbackSdk = await loadSDK(fallbackRoot);
    assert.equal(Reflect.get(fallbackSdk, "source"), "bundled-sdk");
  });

  nodeIt(
    "uses a virtual SDK only for the running host and resolves SDK overrides from their own package",
    (t) => {
      const pkgRoot = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: {
            ".": { import: "./dist/index.js" },
            "./sdk": { import: "./dist/bundle/index.js", default: "./dist/bundle/index.js" },
          },
        }),
        { includeBundle: true },
      );
      const override = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: { "./sdk": { import: "./dist/bundle/index.js" } },
        }),
        { includeBundle: true },
      );
      const embedded = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: {
            "./sdk": {
              types: "./dist/index.d.ts",
              import: "./dist/bundle/index.js",
              default: "./dist/bundle/index.js",
            },
          },
        }),
        { includeBundle: true },
      );
      const official = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      const unrelated = createFakePackage(t, '{"name":"unrelated","type":"module"}');
      const missingManifest = createFakePackage(t, undefined);
      const hostUrl = pathToFileURL(path.join(REPO_ROOT, "src/agent/host.ts")).href;
      const probeScript = `
import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import { registerHooks } from "node:module";

const VIRTUAL_PREFIX = "pi-virtual:";
const TARGET_SPECIFIER = "@earendil-works/pi-coding-agent/sdk";
const VIRTUAL_URL = VIRTUAL_PREFIX + encodeURIComponent(TARGET_SPECIFIER);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === TARGET_SPECIFIER) {
      return { url: VIRTUAL_URL, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === VIRTUAL_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export const source = "virtual-bundled-sdk";\\n',
      };
    }
    return next(url, context);
  },
});

try {
  const { loadSDK } = await import(${JSON.stringify(hostUrl)});
  const sdk = await loadSDK(${JSON.stringify(pkgRoot)});
  assert.equal(sdk.source, "virtual-bundled-sdk");
  const spawned = [];
  subscribe("child_process", ({ process }) => spawned.push(process.spawnfile));
  process.env.PI_PACKAGE_DIR = ${JSON.stringify(embedded)};
  assert.equal((await loadSDK(process.env.PI_PACKAGE_DIR)).source, "bundled-sdk");
  assert.deepEqual(spawned, [], "a single SDK target should not start a resolver process");
  process.env.PI_PACKAGE_DIR = ${JSON.stringify(override)};
  assert.equal((await loadSDK(process.env.PI_PACKAGE_DIR)).source, "bundled-sdk");
  assert.equal(spawned.length, 1, "import-only exports still use native ESM resolution");
  assert.equal((await loadSDK(${JSON.stringify(official)})).source, "unbundled-index");
  assert.equal((await loadSDK(${JSON.stringify(unrelated)})).source, "bundled-sdk");
  assert.equal((await loadSDK(${JSON.stringify(missingManifest)})).source, "bundled-sdk");
  assert.equal((await loadSDK(${JSON.stringify(path.join(pkgRoot, "missing"))})).source, "bundled-sdk");
  process.env.PI_PACKAGE_DIR = ${JSON.stringify(unrelated)};
  assert.equal((await loadSDK(${JSON.stringify(missingManifest)})).source, "virtual-bundled-sdk");
} finally {
  hook.deregister();
}
`;
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", probeScript, path.join(pkgRoot, "dist/index.js")],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(
        result.status,
        0,
        `virtual SDK hook probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    },
  );
});

nodeDescribe("child vs parent TUI renderer loading", () => {
  nodeIt(
    "skips compact-cards, @earendil-works/pi-tui, and bare @earendil-works/pi-coding-agent imports in child mode",
    () => {
      const entryUrl = pathToFileURL(path.join(REPO_ROOT, "src/index.ts")).href;
      const probeScript = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const forbidden = [];
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "@earendil-works/pi-coding-agent" ||
      specifier.startsWith("@earendil-works/pi-coding-agent/") ||
      specifier === "@earendil-works/pi-tui" ||
      specifier.startsWith("@earendil-works/pi-tui/") ||
      specifier.includes("compact-cards") ||
      specifier.includes("observe.")
    ) {
      forbidden.push({ specifier, parentURL: context.parentURL });
    }
    return next(specifier, context);
  },
});

try {
  const { default: ext } = await import(${JSON.stringify(entryUrl)});
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: ${JSON.stringify(getPiAgentDir())},
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [ext],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const registered = loaded.extensions.at(0);
  assert.ok(registered !== undefined);
  assert.deepEqual(
    forbidden,
    [],
    "child mode must not import bare pi-coding-agent, compact-cards, observe, or pi-tui",
  );
  assert.equal(registered.messageRenderers.size, 0, "child mode must not register TUI message renderers");
  for (const name of ["delegate", "agent_runs", "intercom"]) {
    const tool = registered.tools.get(name);
    assert.ok(tool !== undefined, name);
    assert.equal(tool.definition.renderResult, undefined, name + " must omit renderResult in child mode");
  }
} finally {
  hook.deregister();
}
`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PI_INTERCOM_ROOT_SESSION_ID: "child-probe-session",
          PI_INTERCOM_PARENT_SESSION_ID: "child-probe-session",
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(
        result.status,
        0,
        `child probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    },
  );

  nodeIt(
    "compiled dist/index.js in child mode keeps runner ./sdk SessionManager identity without importing bare @earendil-works/pi-coding-agent",
    (t) => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ps-child-dist-"));
      t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
      const distDir = path.join(workspace, "dist");
      fs.writeFileSync(path.join(workspace, "package.json"), '{"type":"module"}\n');
      fs.symlinkSync(
        path.join(REPO_ROOT, "node_modules"),
        path.join(workspace, "node_modules"),
        "dir",
      );
      const compiler = compilerInvocation();
      const compile = spawnSync(
        compiler.command,
        [...compiler.args, "-p", "tsconfig.build.json", "--outDir", distDir],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
      );
      assert.equal(
        compile.status,
        0,
        `compile failed:\nstdout: ${compile.stdout}\nstderr: ${compile.stderr}`,
      );

      const fakeHost = createFakePackage(
        t,
        JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          type: "module",
          exports: {
            ".": { import: "./dist/index.js" },
            "./sdk": {
              types: "./dist/index.d.ts",
              import: "./dist/bundle/index.js",
              default: "./dist/bundle/index.js",
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(fakeHost, "dist", "index.js"),
        `export class SessionManager {}
export function getPackageDir() { return ${JSON.stringify(fakeHost)}; }
export const source = "unbundled-index";
`,
      );
      fs.writeFileSync(
        path.join(fakeHost, "dist", "bundle", "index.js"),
        `export class SessionManager {}
export function getPackageDir() { return ${JSON.stringify(fakeHost)}; }
export const source = "bundled-sdk";
`,
      );

      const hostUrl = pathToFileURL(path.join(distDir, "agent/host.js")).href;
      const entryUrl = pathToFileURL(path.join(distDir, "index.js")).href;
      const probeScript = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const { loadSDK, rememberSDK } = await import(${JSON.stringify(hostUrl)});
const runnerSdk = await loadSDK(${JSON.stringify(fakeHost)});
assert.equal(runnerSdk.source, "bundled-sdk");
const remembered = { ...runnerSdk };
rememberSDK(remembered);

const forbidden = [];
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "@earendil-works/pi-coding-agent" ||
      specifier.startsWith("@earendil-works/pi-coding-agent/") ||
      specifier === "@earendil-works/pi-tui" ||
      specifier.startsWith("@earendil-works/pi-tui/") ||
      specifier.includes("compact-cards") ||
      specifier.includes("observe.")
    ) {
      forbidden.push({ specifier, parentURL: context.parentURL });
    }
    return next(specifier, context);
  },
});

try {
  const { default: ext } = await import(${JSON.stringify(entryUrl)});
  const loader = new DefaultResourceLoader({
    cwd: ${JSON.stringify(workspace)},
    agentDir: ${JSON.stringify(getPiAgentDir())},
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [ext],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(
    forbidden,
    [],
    "compiled dist/index.js in child mode must never import bare pi-coding-agent or TUI modules",
  );
  // Both PI_PACKAGE_DIR set (file-URL cache) and unset (rememberSDK) keep runner ./sdk identity.
  assert.equal((await loadSDK(${JSON.stringify(fakeHost)})).SessionManager, runnerSdk.SessionManager);
  delete process.env.PI_PACKAGE_DIR;
  assert.equal(await loadSDK(${JSON.stringify(fakeHost)}), remembered);
} finally {
  hook.deregister();
}
`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: workspace,
        env: {
          ...process.env,
          PI_PACKAGE_DIR: fakeHost,
          PI_INTERCOM_ROOT_SESSION_ID: "child-dist-probe",
          PI_INTERCOM_PARENT_SESSION_ID: "child-dist-probe",
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(
        result.status,
        0,
        `compiled child probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    },
  );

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
    "does not export dead hasStartupWait, reads package.json once per synchronous loadSDK step, and never reuses stale manifests across async/lazy boundaries",
    async (t) => {
      assert.equal("hasStartupWait" in hostModule, false);
      const pkgRoot = createFakePackage(
        t,
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      const manifestFile = path.join(fs.realpathSync(pkgRoot), "package.json");
      const rawManifestFile = path.join(pkgRoot, "package.json");
      const originalReadFileSync = defaultFs.readFileSync;
      let manifestReads = 0;
      const readMock = t.mock.method(
        defaultFs,
        "readFileSync",
        (...args: Parameters<typeof defaultFs.readFileSync>) => {
          const target = String(args[0]);
          if (target === manifestFile || target === rawManifestFile) {
            manifestReads += 1;
          }
          return originalReadFileSync.apply(defaultFs, args);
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

      const sdk = await loadSDK(pkgRoot);
      assert.equal(Reflect.get(sdk, "source"), "unbundled-index");
      assert.equal(manifestReads, 1, "loadSDK should read package.json once");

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
