#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostRoot } from "./compat-host.mjs";
import { sanitizedEnv } from "./fork-host.mjs";
import { compilerInvocation } from "./typescript.mjs";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { assertValid } from "../src/shared/schema.ts";
import { trySignalChildTree } from "../src/shared/post-exit-stdio-guard.ts";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/package-smoke.mjs [tarball]\n\nPack and install the single-entry package, or test an existing tarball unchanged. Check both public type exports with an external strict consumer. Verify host SDK identity, TypeBox-free detached validation, and execute a real native actor using a credential-free local provider. No publication or paid model calls.\nExit codes: 0 passed; 1 packaging, native execution or cleanup failed.",
  );
  process.exit(0);
}
assert.ok(process.argv.length <= 3, "Expected at most one package tarball; use --help");

/** @type {unknown} */
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(isRecord(packageJson));
assert.ok(typeof packageJson["name"] === "string" && typeof packageJson["version"] === "string");
assert.ok(isRecord(packageJson["devDependencies"]));
const packageName = packageJson["name"];
const devDependencies = packageJson["devDependencies"];
function pinnedDependency(/** @type {string} */ name) {
  const version = devDependencies[name];
  assert.ok(typeof version === "string", `Missing development pin for ${name}`);
  return version;
}
const piPin = pinnedDependency("@earendil-works/pi-coding-agent");
const tarball = process.argv[2] ?? process.env["PI_COMPAT_TARBALL"];
const candidate = tarball === undefined ? undefined : resolve(tarball);
const root = mkdtempSync(join(tmpdir(), "ps-package-"));
const packDir = join(root, "pack");

const cancellation = new AbortController();
/** @type {Set<(signal: NodeJS.Signals) => void>} */
const activeChildren = new Set();
const cancel = (/** @type {NodeJS.Signals} */ signal) => {
  cancellation.abort(new Error(`Cancelled by ${signal}`));
  process.exitCode = 1;
  for (const terminate of activeChildren) {
    terminate(signal);
  }
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, cancel);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} [cwd]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ input?: string | undefined }} [options]
 * @returns {Promise<string>}
 */
async function run(command, args, cwd = process.cwd(), env = process.env, options = {}) {
  cancellation.signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32" });
  const state = { timedOut: false };
  let terminating = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let killTimer;
  const terminate = (/** @type {NodeJS.Signals} */ signal) => {
    if (terminating) {
      return;
    }
    terminating = true;
    trySignalChildTree(child, signal);
    // Budget two owned-process stops (10s each), native session shutdown (5s), and margin.
    killTimer = setTimeout(() => {
      trySignalChildTree(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    }, 30_000);
    killTimer.unref();
  };
  const onExit = () => {
    if (terminating) {
      trySignalChildTree(child, "SIGKILL");
    }
  };
  child.once("exit", onExit);
  activeChildren.add(terminate);
  const timer = setTimeout(() => {
    state.timedOut = true;
    terminate("SIGTERM");
  }, 120_000);
  /** @type {unknown} */ let failure;
  const output = { stdout: "", stderr: "" };
  for (const name of /** @type {const} */ (["stdout", "stderr"])) {
    let bytes = 0;
    child[name].setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16 * 1024 * 1024) {
        failure ??= new Error(`${name} exceeded the output limit`);
        terminate("SIGTERM");
        return;
      }
      output[name] += chunk;
    });
  }
  child.stdin.on("error", () => {
    // A command may exit before reading RPC input; the exit status is authoritative.
  });
  child.stdin.end(options.input);
  try {
    await once(child, "close");
  } catch (error) {
    failure ??= error;
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    child.off("exit", onExit);
    activeChildren.delete(terminate);
  }
  cancellation.signal.throwIfAborted();
  if (state.timedOut || child.exitCode !== 0 || failure !== undefined) {
    const reason = failure instanceof Error ? `\n${failure.message}` : "";
    throw new Error(
      `${command} ${args.join(" ")}${state.timedOut ? " timed out" : " failed"} (code=${child.exitCode ?? "none"}, signal=${child.signalCode ?? "none"})${reason}\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`,
      { cause: failure },
    );
  }
  return output.stdout;
}

function verifyManifest(/** @type {unknown} */ manifest) {
  assert.ok(isRecord(manifest) && isRecord(manifest["pi"]));
  assert.equal(manifest["name"], "@fitchmultz/pi-subagents");
  assert.notEqual(manifest["private"], true);
  assert.deepEqual(manifest["publishConfig"], { access: "public" });
  assert.equal(manifest["bin"], undefined, "no legacy installer");
  assert.deepEqual(manifest["pi"]["extensions"], ["./dist/index.js"]);
  assert.equal(manifest["pi"]["skills"], undefined);
  assert.equal(manifest["pi"]["agents"], undefined);
  assert.equal(manifest["pi"]["prompts"], undefined);
  assert.ok(isRecord(manifest["exports"]));
  assert.deepEqual(
    Object.keys(manifest["exports"]).sort(),
    ["./durable", "./intercom-client", "./package.json"],
    "All public code exports must be covered by the packed consumer fixtures",
  );
}

async function installProduction(
  /** @type {{ filename?: string, files?: { path: string }[] }} */ pack,
) {
  assert.ok(pack.filename !== undefined, "npm pack must report a filename");
  const installDir = join(root, "npm");
  mkdirSync(installDir);
  writeFileSync(
    join(installDir, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--omit=dev",
      "--legacy-peer-deps",
      join(packDir, pack.filename),
    ],
    installDir,
  );
  const installed = join(installDir, "node_modules", packageName);
  const standalone = join(root, "standalone");
  cpSync(installed, standalone, { recursive: true });
  const standaloneManifestPath = join(standalone, "package.json");
  const rawStandaloneManifest = readFileSync(standaloneManifestPath, "utf8");
  /** @type {unknown} */
  const parsedStandaloneManifest = JSON.parse(rawStandaloneManifest);
  assert.ok(isRecord(parsedStandaloneManifest));
  const { devDependencies: _devDeps, ...runtimeStandaloneManifest } = parsedStandaloneManifest;
  writeFileSync(standaloneManifestPath, `${JSON.stringify(runtimeStandaloneManifest, null, 2)}\n`);
  try {
    await run(
      "npm",
      ["install", "--ignore-scripts", "--omit=dev", "--legacy-peer-deps"],
      standalone,
    );
  } finally {
    writeFileSync(standaloneManifestPath, rawStandaloneManifest);
  }
  for (const directory of [join(installDir, "node_modules"), join(standalone, "node_modules")]) {
    for (const name of [
      "typescript",
      "typebox",
      "@earendil-works/pi-agent-core",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
    ]) {
      assert.equal(
        existsSync(join(directory, name)),
        false,
        `runtime-only installation shadows host dependency ${name}`,
      );
    }
  }
  return [
    { packageRoot: installed, consumerDir: installDir },
    { packageRoot: standalone, consumerDir: standalone },
  ];
}

/** The command other devices run over SSH answers from a runtime-only install without a broker. */
async function verifyRemoteCommand(/** @type {string} */ packageRoot) {
  const stdout = await run(
    process.execPath,
    [join(packageRoot, "dist/pi-intercom/remote-cli.js")],
    root,
    {
      ...process.env,
      PI_INTERCOM_RUNTIME_DIR: join(root, "ic"),
    },
    { input: JSON.stringify({ version: 1, command: "list", origin: "package-smoke" }) },
  );
  /** @type {unknown} */
  const reply = JSON.parse(stdout);
  assert.ok(isRecord(reply) && typeof reply["now"] === "number", stdout);
  assert.deepEqual({ ...reply, now: 0 }, { version: 1, now: 0, sessions: [] });
}

const clientFixture = "intercom-client-consumer.test-d.mts";

function copyFixture(/** @type {string} */ filename, /** @type {string} */ destination) {
  cpSync(new URL(`../test/fixtures/${filename}`, import.meta.url), join(destination, filename));
}

async function verifyDeclarations(/** @type {string} */ filename) {
  const consumerDir = join(root, "types");
  mkdirSync(consumerDir);
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--strict-peer-deps",
      "--no-audit",
      "--no-fund",
      join(packDir, filename),
      `@types/node@${pinnedDependency("@types/node")}`,
    ],
    consumerDir,
  );
  const fixtures = [
    "package-consumer.tsconfig.json",
    "intercom-client-contract.test-d.ts",
    clientFixture,
    "durable-consumer.test-d.mts",
  ];
  for (const fixture of fixtures) {
    copyFixture(fixture, consumerDir);
  }
  const compiler = compilerInvocation();
  const installed = realpathSync(join(consumerDir, "node_modules", packageName));
  for (const condition of ["default", "development"]) {
    const development = condition === "development";
    if (development) {
      await run(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--strict-peer-deps",
          "--no-audit",
          "--no-fund",
          `@types/semver@${pinnedDependency("@types/semver")}`,
        ],
        consumerDir,
      );
    }
    const listing = await run(
      compiler.command,
      [
        ...compiler.args,
        "--project",
        "package-consumer.tsconfig.json",
        "--listFiles",
        ...(development
          ? ["--customConditions", "development", "--allowImportingTsExtensions"]
          : []),
      ],
      consumerDir,
    );
    const files = new Set(
      listing
        .trim()
        .split(/\r?\n/u)
        .map((file) => resolve(file)),
    );
    const directory = development ? "src" : "dist";
    const extension = development ? "ts" : "d.ts";
    for (const entry of ["durable/index", "intercom-client"]) {
      const target = join(installed, directory, `${entry}.${extension}`);
      assert.ok(files.has(target), `${condition} consumer did not check ${target}`);
    }
    console.log(`[package-smoke] strict ${condition} types passed for both public code exports`);
  }
}

async function verifyRuntimeExports(/** @type {string} */ consumerDir) {
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
import { connectIntercom } from "@fitchmultz/pi-subagents/intercom-client";
import { SUBAGENTS_PEER_PROTOCOL, createSubagentsDurableExtension, loadSubagentsDurableExtension } from "@fitchmultz/pi-subagents/durable";
assert.equal(typeof connectIntercom, "function");
assert.equal(SUBAGENTS_PEER_PROTOCOL, "fitchmultz.subagents/v1");
assert.equal(typeof createSubagentsDurableExtension, "function");
assert.equal(typeof loadSubagentsDurableExtension, "function");`,
    ],
    consumerDir,
    { ...process.env, PI_INTERCOM_RUNTIME_DIR: join(root, "ic") },
  );
}

async function verifyHostSdk(
  /** @type {typeof import("../src/agent/host.ts")} */ nativeHost,
  /** @type {typeof import("@earendil-works/pi-coding-agent")} */ sdk,
) {
  const loadedSdk = await nativeHost.loadSDK(hostRoot);
  /** @type {unknown} */
  const hostManifest = JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8"));
  assert.ok(isRecord(hostManifest), "selected host package.json must be an object");
  if (
    isRecord(hostManifest["exports"]) &&
    hostManifest["exports"]["./sdk"] !== undefined &&
    hostManifest["exports"]["./sdk"] !== null
  ) {
    const bundlePath = join(hostRoot, "dist/bundle/index.js");
    assert.ok(
      existsSync(bundlePath),
      "selected host ./sdk bundle must exist at dist/bundle/index.js",
    );
    /** @type {unknown} */
    const expectedSdk = await import(pathToFileURL(bundlePath).href);
    assert.equal(loadedSdk, expectedSdk, "actor must load the exact selected host ./sdk bundle");
    return;
  }
  assert.equal(loadedSdk, sdk, "actor must use the exact selected host SDK");
}

async function verifyRuntime(
  /** @type {{ packageRoot: string, consumerDir: string }} */ { packageRoot, consumerDir },
) {
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  verifyManifest(manifest);
  await verifyRuntimeExports(consumerDir);
  if (packageRoot !== consumerDir) {
    copyFixture(clientFixture, consumerDir);
  }
  await verifyRemoteCommand(packageRoot);
  // compat-host verifies this specifier resolves to the selected native graph.
  const sdk = await import("@earendil-works/pi-coding-agent");
  /** @type {typeof import("../src/agent/host.ts")} */
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
  const nativeHost = await import(pathToFileURL(join(packageRoot, "dist/agent/host.js")).href);
  await verifyHostSdk(nativeHost, sdk);
  assert.equal(
    existsSync(join(packageRoot, "dist/agent/typebox.js")),
    false,
    "retired TypeBox adapter must not ship",
  );
  await verifyDetachedValidation(packageRoot);
  /** @type {typeof import("../src/pi-intercom/broker/spawn.ts")} */
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
  const broker = await import(
    pathToFileURL(join(packageRoot, "dist/pi-intercom/broker/spawn.js")).href
  );
  assert.equal(realpathSync(broker.getBrokerSpawnOptions().cwd), realpathSync(packageRoot));
  const help = await run(
    process.execPath,
    [join(packageRoot, "scripts/intercom-bridge-credentials.mjs"), "--help"],
    root,
  );
  assert.match(help, /Usage: node scripts\/intercom-bridge-credentials.mjs/);
  await verifyAgyObserverRuntime(packageRoot);
  process.stdout.write(
    await run(
      process.execPath,
      [
        fileURLToPath(new URL("./native-package-smoke.mjs", import.meta.url)),
        packageRoot,
        ...(packageRoot === consumerDir
          ? ["--cli-only"]
          : [consumerDir, join(consumerDir, clientFixture)]),
      ],
      root,
      {
        ...process.env,
        PI_PACKAGE_DIR: hostRoot,
        PATH:
          process.platform === "android"
            ? `${dirname(process.execPath)}:/system/bin`
            : "/usr/bin:/bin",
      },
    ),
  );
}

async function verifyAgyObserverRuntime(/** @type {string} */ packageRoot) {
  const observeCli = join(packageRoot, "dist/pi-intercom/agy/observe-cli.js");
  const linkDir = mkdtempSync(join(root, "observe-link-"));
  const observeLink = join(linkDir, "observe-cli.js");
  symlinkSync(observeCli, observeLink);
  const directHelp = await run(process.execPath, [observeCli, "--help"], root);
  assert.match(directHelp, /Usage: observe-cli/);
  const linkedHelp = await run(process.execPath, [observeLink, "--help"], root);
  assert.match(linkedHelp, /Usage: observe-cli/);
  // Load the standalone viewer modules against only the runtime-only production install
  // plus the selected host Pi SDK so bare dev-only @earendil-works/pi-tui imports fail fast.
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const [cli, layout, screen] = await Promise.all([
  import(${JSON.stringify(pathToFileURL(observeCli).href)}),
  import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/observe-layout.js")).href)}),
  import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/observe-screen.js")).href)}),
]);
assert.equal(typeof cli.runAgyObserveCli, "function");
assert.equal(typeof layout.actionText, "function");
assert.equal(typeof layout.actionHints, "function");
assert.equal(typeof screen.ObserverScreen, "function");`,
    ],
    root,
    {
      ...process.env,
      PI_PACKAGE_DIR: hostRoot,
    },
  );
}

async function verifyDetachedValidation(/** @type {string} */ packageRoot) {
  const probeRoot = mkdtempSync(join(root, "detached-"));
  const fakeBin = join(probeRoot, "fake-bin");
  const fakeSdk = join(probeRoot, "fake-pi-sdk");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeSdk, { recursive: true });
  writeFileSync(
    join(fakeSdk, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: piPin,
    }),
  );
  const fakeCli = join(fakeSdk, "cli.js");
  writeFileSync(fakeCli, "#!/usr/bin/env node\n", { mode: 0o755 });
  chmodSync(fakeCli, 0o755);
  symlinkSync(fakeCli, join(fakeBin, "pi"));
  const expectedSdk = realpathSync(fakeSdk);
  const smokeEnv = sanitizedEnv();
  delete smokeEnv["PREFIX"];
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const hook = registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^typebox(?:\\/|$)/, "detached runtime must not load typebox");
    return next(specifier, context);
  },
});
try {
  const [contracts, schema, host] = await Promise.all([
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/contracts.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/shared/schema.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/host.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/storage.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/usage.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/agy/mcp-server.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/claude/mcp-server.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/claude/hook-cli.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/codex/mcp-server.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/codex/hook-cli.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/harness/daemon.js")).href)}),
  ]);
  schema.assertValid(contracts.readySchema, { token: "smoke", extra: true });
  assert.throws(() => schema.assertValid(contracts.readySchema, { token: 123 }), /\\/token:/);
  assert.equal(host.packageRoot(), ${JSON.stringify(expectedSdk)});
} finally {
  hook.deregister();
}`,
    ],
    root,
    {
      ...smokeEnv,
      HOME: root,
      PATH: `${fakeBin}:${dirname(process.execPath)}`,
      PI_INTERCOM_ROOT_SESSION_ID: "package-smoke",
      PI_INTERCOM_PARENT_SESSION_ID: "package-smoke",
    },
  );
}

try {
  mkdirSync(packDir);
  verifyManifest(packageJson);
  process.env["PI_PACKAGE_DIR"] = hostRoot;
  const packValidator = compile(
    arr(
      obj(
        {
          name: str(),
          version: str(),
          filename: str(),
          files: arr(obj({ path: str() }, { open: true })),
        },
        { open: true },
      ),
    ),
  );
  /** @type {unknown} */
  const report = JSON.parse(
    await run("npm", [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      packDir,
      ...(candidate !== undefined ? [candidate] : []),
    ]),
  );
  // npm 12 reports by package name; earlier npm versions report an array.
  assert.ok(isRecord(report) || isUnknownArray(report));
  const packReports = Object.values(report);
  assertValid(packValidator, packReports);
  const pack = packReports[0];
  assert.ok(pack !== undefined && Array.isArray(pack.files), "npm pack must report files");
  if (candidate !== undefined) {
    assert.equal(pack.name, packageJson["name"]);
    assert.equal(pack.version, packageJson["version"], "Candidate version differs from source");
    assert.ok(
      readFileSync(join(packDir, pack.filename)).equals(readFileSync(candidate)),
      "npm changed the candidate tarball",
    );
  }
  const files = pack.files;
  const paths = new Set(files.map((file) => file.path));
  for (const path of [
    "package.json",
    "LICENSE",
    "README.md",
    "dist/index.js",
    "dist/durable/index.js",
    "dist/durable/index.d.ts",
    "dist/intercom-client.js",
    "dist/intercom-client.d.ts",
    "dist/build-info.js",
    "dist/agent/runner.js",
    "dist/pi-intercom/broker/broker.js",
    "dist/pi-intercom/bridge.js",
    "dist/pi-intercom/remote-cli.js",
    "dist/pi-intercom/agy/observe-cli.js",
    "dist/pi-intercom/claude/mcp-server.js",
    "dist/pi-intercom/claude/hook-cli.js",
    "dist/pi-intercom/codex/mcp-server.js",
    "dist/pi-intercom/codex/hook-cli.js",
    "dist/pi-intercom/harness/daemon.js",
    "src/index.ts",
    "src/agent/index.ts",
    "roam/plugin.json",
    "roam/plugin.ts",
    "roam/worker.ts",
    "roam/web.tsx",
    "roam/subagents.module.css",
    "roam/README.md",
    "docs/reference.md",
  ]) {
    assert.ok(paths.has(path), `npm pack is missing ${path}`);
  }
  assert.deepEqual(
    [...paths].filter((path) => path.startsWith("scripts/")).sort(),
    [
      "scripts/build.mjs",
      "scripts/intercom-bridge-credentials.mjs",
      "scripts/intercom-remote.mjs",
      "scripts/prepare.mjs",
      "scripts/typescript.mjs",
    ],
    "npm pack ships only install and operator scripts",
  );
  for (const path of paths) {
    assert.doesNotMatch(
      path,
      /^(?:agents|skills|prompts|generated)\//,
      "no profiles, skills, prompt templates or old generated validators",
    );
    assert.notEqual(path, "dist/extension/index.js", "retired orchestration entry must not ship");
    assert.notEqual(path, "install.mjs", "no legacy installer");
  }
  await verifyDeclarations(pack.filename);
  for (const packageRoot of await installProduction(pack)) {
    // Qualify both the npm node_modules location and standalone git-style production graph.
    await verifyRuntime(packageRoot);
  }
  console.log(
    `[package-smoke] ${pack.name}@${pack.version}: ${pack.files.length} files; one entry, zero profiles/skills/prompts; runtime-only npm and standalone CLI passed; npm native actor passed`,
  );
} catch (error) {
  console.error(
    `[package-smoke] ${error instanceof Error ? (error.stack ?? "no stack") : JSON.stringify(error)}`,
  );
  process.exitCode = 1;
} finally {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.off(signal, cancel);
  }
  rmSync(root, { recursive: true, force: true });
}
