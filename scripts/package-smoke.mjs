#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
import { promisify } from "node:util";
import { hostRoot } from "./compat-host.mjs";
import { sanitizedEnv } from "./fork-host.mjs";
import { compilerInvocation } from "./typescript.mjs";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { assertValid } from "../src/shared/schema.ts";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/package-smoke.mjs [tarball]\n\nPack and install the single-entry package without development dependencies, or test an existing tarball unchanged. Verify host SDK identity, TypeBox-free detached validation, and execute a real native actor using a credential-free local provider. No publication or paid model calls.\nExit codes: 0 passed; 1 packaging, native execution or cleanup failed.",
  );
  process.exit(0);
}
assert.ok(process.argv.length <= 3, "Expected at most one package tarball; use --help");

/** @type {unknown} */
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(isRecord(packageJson));
assert.ok(typeof packageJson.name === "string" && typeof packageJson.version === "string");
assert.ok(isRecord(packageJson.devDependencies));
const packageName = packageJson.name;
const piPin = packageJson.devDependencies["@earendil-works/pi-coding-agent"];
assert.ok(typeof piPin === "string");
const tarball = process.argv[2] ?? process.env.PI_COMPAT_TARBALL;
const candidate = tarball === undefined ? undefined : resolve(tarball);
const root = mkdtempSync(join(tmpdir(), "ps-package-"));
const packDir = join(root, "pack");
mkdirSync(packDir);

const cancellation = new AbortController();
/** @type {Set<import("node:child_process").ChildProcess>} */
const activeChildren = new Set();
const cancel = (/** @type {NodeJS.Signals} */ signal) => {
  cancellation.abort(new Error(`Cancelled by ${signal}`));
  process.exitCode = 1;
  for (const child of activeChildren) {
    child.kill(signal);
  }
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, cancel);
}

const execFileAsync = promisify(execFile);

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {unknown} error
 * @param {boolean} timedOut
 * @returns {Error}
 */
function formatExecFailure(command, args, error, timedOut) {
  const record = isRecord(error) ? error : {};
  const stdout = typeof record.stdout === "string" ? record.stdout : "";
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  const code =
    typeof record.code === "string" || typeof record.code === "number"
      ? String(record.code)
      : "none";
  const signal = typeof record.signal === "string" ? record.signal : "none";
  const killed = record.killed === true ? "true" : "false";
  const reason = error instanceof Error && error.message !== "" ? `\n${error.message}` : "";
  return new Error(
    `${command} ${args.join(" ")}${timedOut ? " timed out" : " failed"} (code=${code}, signal=${signal}, killed=${killed}${timedOut ? ", timedOut=true" : ""})${reason}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    error instanceof Error ? { cause: error } : undefined,
  );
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
  // execFile abort rejects before the child closes, so forward the signal and await close.
  const pending = execFileAsync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const child = pending.child;
  activeChildren.add(child);
  /** @type {{ timedOut: boolean }} */
  const timeout = { timedOut: false };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let killTimer;
  const timer = setTimeout(() => {
    timeout.timedOut = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 5_000);
    killTimer.unref();
  }, 120_000);
  if (options.input !== undefined) {
    child.stdin?.on("error", () => {
      // A command may exit before reading RPC input; execFile reports its exit status.
    });
    child.stdin?.end(options.input);
  }
  let result;
  try {
    result = await pending;
  } catch (error) {
    cancellation.signal.throwIfAborted();
    throw formatExecFailure(command, args, error, timeout.timedOut);
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    activeChildren.delete(child);
  }
  cancellation.signal.throwIfAborted();
  if (timeout.timedOut) {
    throw formatExecFailure(
      command,
      args,
      {
        stdout: result.stdout,
        stderr: result.stderr,
        code: child.exitCode,
        signal: child.signalCode,
        killed: child.killed,
      },
      true,
    );
  }
  return result.stdout;
}

function verifyManifest(/** @type {unknown} */ manifest) {
  assert.ok(isRecord(manifest) && isRecord(manifest.pi));
  assert.equal(manifest.name, "@fitchmultz/pi-subagents");
  assert.notEqual(manifest.private, true);
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.equal(manifest.bin, undefined, "no legacy installer");
  assert.deepEqual(manifest.pi.extensions, ["./dist/index.js"]);
  assert.equal(manifest.pi.skills, undefined);
  assert.equal(manifest.pi.agents, undefined);
  assert.equal(manifest.pi.prompts, undefined);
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
  assert.ok(isRecord(reply) && typeof reply.now === "number", stdout);
  assert.deepEqual({ ...reply, now: 0 }, { version: 1, now: 0, sessions: [] });
}

async function verifyDeclarations(/** @type {string} */ consumerDir) {
  const contract = join(consumerDir, "public-client.test-d.ts");
  const consumer = join(consumerDir, "intercom-client-consumer.test-d.mts");
  cpSync(new URL("../test/fixtures/intercom-client-contract.test-d.ts", import.meta.url), contract);
  cpSync(
    new URL("../test/fixtures/intercom-client-consumer.test-d.mts", import.meta.url),
    consumer,
  );
  const compiler = compilerInvocation();
  await run(
    compiler.command,
    [
      ...compiler.args,
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "false",
      "--exactOptionalPropertyTypes",
      "--noUncheckedIndexedAccess",
      "--target",
      "ES2025",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--types",
      "node",
      "--typeRoots",
      fileURLToPath(new URL("../node_modules/@types", import.meta.url)),
      contract,
      consumer,
    ],
    consumerDir,
  );
  return consumer;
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
    isRecord(hostManifest.exports) &&
    hostManifest.exports["./sdk"] !== undefined &&
    hostManifest.exports["./sdk"] !== null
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
  const consumer = await verifyDeclarations(consumerDir);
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
        ...(packageRoot === consumerDir ? ["--cli-only"] : [consumerDir, consumer]),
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
  delete smokeEnv.PREFIX;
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
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/overseer-pause.js")).href)}),
    import(${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/overseer-skeptic.js")).href)}),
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
  verifyManifest(packageJson);
  process.env.PI_PACKAGE_DIR = hostRoot;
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
    assert.equal(pack.name, packageJson.name);
    assert.equal(pack.version, packageJson.version, "Candidate version differs from source");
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
