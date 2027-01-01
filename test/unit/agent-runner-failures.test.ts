import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { getCompileCacheDir } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import { preflight } from "../../src/agent/preflight.ts";
import { actor, alive, ownIdentity } from "../../src/agent/process.ts";
import { stopChildren } from "../../src/agent/shutdown.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { startRunnerChild } from "../support/agent-runner.ts";
import { json, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

nodeTest(
  "runner environment falls back to the current SDK when the saved SDK has been pruned",
  () => {
    const savedSdk = path.join(text(process.env["HOME"]), "pruned-sdk");
    const env = childEnvironment({ sdk: savedSdk, agentDir: getPiAgentDir(), owner: "owner" });
    assert.equal(fs.realpathSync(text(env["PI_PACKAGE_DIR"])), fs.realpathSync(packageRoot()));
  },
);

nodeTest(
  "redirectRunnerLog survives log write EBADF and preserves exit code 1 on uncaught errors",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "runner-log-ebadf-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const rootId = "44444444-4444-4444-8444-444444444444";
    fs.mkdirSync(path.join(base, rootId), { recursive: true });
    const marker = path.join(root, "survived");
    const preflightUrl = new URL("../../src/agent/preflight.ts", import.meta.url).href;
    const script = path.join(root, "probe.mjs");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
let logFd;
const realOpen = fs.openSync;
fs.openSync = function (...args) {
  const fd = realOpen.apply(fs, args);
  if (String(args[0]).endsWith("runner.log")) {
    logFd = fd;
  }
  return fd;
};
syncBuiltinESMExports();
const { validateRunner } = await import(${JSON.stringify(preflightUrl)});
await validateRunner();
fs.closeSync(logFd);
console.log("log after close");
process.stdout.write("stdout after close\\n");
process.stderr.write("stderr after close\\n");
fs.writeFileSync(${JSON.stringify(marker)}, "ok");
setImmediate(() => {
  throw new Error("fatal after EBADF");
});
`,
    );
    const child = childProcess.fork(script, [], {
      cwd: root,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.send({
      type: "authorize",
      base,
      rootId,
      token: "tok-ebadf",
      firstId: rootId,
    });
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
    });
    assert.equal(fs.existsSync(marker), true, "runner must survive Writable log write errors");
    assert.equal(code, 1, "uncaughtExceptionMonitor write failure must not exit with code 7");
  },
);

nodeTest(
  "runner disposes prepared modelRuntime if SDK createAgentSessionRuntime throws before invoking childRuntime",
  async (t) => {
    const root = fs.mkdtempSync(
      path.join(text(process.env["HOME"]), "runner-pre-factory-dispose-"),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const base = path.join(root, "runs", "owner-pre-factory");
    const rootId = "55555555-5555-4555-8555-555555555555";
    const runDir = path.join(base, rootId);
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    fs.writeFileSync(
      path.join(agentDir, "extensions", "provider.js"),
      `import { fauxProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const model = fauxProvider({ provider: "pre-factory", models: [{ id: "m1", reasoning: false }] });
  pi.registerProvider(model.provider);
}
`,
    );

    const realSdkRoot = fs.realpathSync(packageRoot());
    const realSdkEntry = new URL(
      "dist/index.js",
      `file://${realSdkRoot.endsWith(path.sep) ? realSdkRoot : `${realSdkRoot}/`}`,
    ).href;
    const disposeLog = path.join(root, "dispose.log");
    const fakeSdk = path.join(root, "fake-sdk");
    fs.mkdirSync(path.join(fakeSdk, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeSdk, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
    );
    fs.writeFileSync(
      path.join(fakeSdk, "dist", "index.js"),
      `import * as fs from "node:fs";
import * as real from ${JSON.stringify(realSdkEntry)};
export * from ${JSON.stringify(realSdkEntry)};
export async function createAgentSessionServices(...args) {
  const services = await real.createAgentSessionServices(...args);
  const originalDispose = services.modelRuntime.dispose.bind(services.modelRuntime);
  services.modelRuntime.dispose = async () => {
    fs.appendFileSync(${JSON.stringify(disposeLog)}, "disposed\\n");
    await originalDispose();
    throw new Error("disposal error must not mask MissingSessionCwdError");
  };
  return services;
}
`,
    );

    const sessionManager = SessionManager.create(cwd, runDir);
    const sessionFile = sessionManager.getSessionFile();
    const header = sessionManager.getHeader();
    assert.ok(sessionFile !== undefined && header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { mode: 0o600 });
    fs.writeFileSync(
      path.join(base, "attachment.json"),
      JSON.stringify({ ...ownIdentity(), generation: "pre-factory", attached: true }),
    );
    fs.writeFileSync(
      path.join(runDir, "launch.json"),
      JSON.stringify({
        version: 1,
        id: rootId,
        rootId,
        owner: "owner-pre-factory",
        cwd,
        agentDir,
        sdk: fakeSdk,
        entry: runtimeEntry(),
        sessionFile,
        sessionId: sessionManager.getSessionId(),
        prompt: "hello",
        context: "fresh",
        provider: "pre-factory",
        model: "m1",
        thinking: "off",
        trusted: true,
        createdAt: Date.now(),
      }),
    );

    const runnerScript = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
    const child = childProcess.fork(runnerScript, [], {
      cwd: root,
      env: childEnvironment({ sdk: fakeSdk, agentDir, owner: "owner-pre-factory" }),
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
    });
    const exitPromise = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (code, signal) => resolve([code, signal]));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });

    const preflightReply = new Promise<unknown>((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        reject(new Error(`runner exited before preflight verdict (${signal ?? String(code)})`)),
      );
    });
    child.send({
      cwd,
      agentDir,
      sdk: fakeSdk,
      entry: runtimeEntry(),
      trusted: true,
      choice: {
        kind: "native",
        input: { model: "pre-factory/m1" },
        thinking: "off",
      },
    });
    const verdict = await preflightReply;
    assert.ok(typeof verdict === "object" && verdict !== null && "model" in verdict);

    // Delete cwd after preflight so SDK createAgentSessionRuntime throws MissingSessionCwdError before calling childRuntime.
    fs.rmSync(cwd, { recursive: true, force: true });
    child.send({
      type: "authorize",
      base,
      rootId,
      token: "tok-pre-factory",
      firstId: rootId,
    });
    child.disconnect();

    const [exitCode] = await exitPromise;
    assert.equal(exitCode, 1);
    const result = json(fs.readFileSync(path.join(runDir, "result.json"), "utf8"));
    assert.equal(result["status"], "failed");
    assert.match(String(result["error"]), /Stored session working directory does not exist/u);
    assert.equal(
      fs.existsSync(disposeLog) ? fs.readFileSync(disposeLog, "utf8") : "",
      "disposed\n",
      "runner must dispose prepared.services.modelRuntime even if SDK rejects before invoking childRuntime",
    );
  },
);

const COMPILE_CACHE_ENV_KEYS = [
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_COMPILE_CACHE",
  "NODE_DISABLE_COMPILE_CACHE",
  "NODE_COMPILE_CACHE_PORTABLE",
  "NODE_COMPILE_CACHE_READONLY",
] as const;

function withCompileCacheEnv(
  t: TestContext,
  overrides: Readonly<Partial<Record<(typeof COMPILE_CACHE_ENV_KEYS)[number], string>>>,
): void {
  const saved = new Map<string, string | undefined>();
  for (const key of COMPILE_CACHE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function hasRegularFiles(dir: string): boolean {
  if (!fs.existsSync(dir)) {
    return false;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() || (entry.isDirectory() && hasRegularFiles(full))) {
      return true;
    }
  }
  return false;
}

async function runCompileCacheChild(
  t: TestContext,
  overrides: Readonly<Partial<Record<(typeof COMPILE_CACHE_ENV_KEYS)[number], string>>>,
): Promise<Record<string, unknown>> {
  withCompileCacheEnv(t, overrides);
  let probeFile = "";
  const { base, owner, launch } = await startRunnerChild(t, {
    provider: "cache-probe",
    model: "m1",
    prompt: "probe",
    thinking: "off",
    readOnly: true,
    waitForCompletion: true,
    prepare: ({ root, agentDir }) => {
      probeFile = path.join(root, "compile-cache-probe.json");
      fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "extensions", "probe.js"),
        `import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { getCompileCacheDir } from "node:module";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const model = fauxProvider({ provider: "cache-probe", models: [{ id: "m1", reasoning: false }] });
  model.setResponses([fauxAssistantMessage("ok")]);
  pi.registerProvider(model.provider);
  pi.on("session_start", () => {
    const sub = spawnSync(process.execPath, ["--input-type=module", "-e", 'import { getCompileCacheDir } from "node:module"; process.stdout.write(JSON.stringify({ dir: getCompileCacheDir() ?? null, env: process.env.NODE_COMPILE_CACHE ?? null }));'], { encoding: "utf8" });
    if (sub.status !== 0) throw new Error(sub.stderr);
    const subProbe = JSON.parse(sub.stdout);
    fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({
      compileCacheDir: getCompileCacheDir() ?? null,
      envNodeCompileCache: process.env.NODE_COMPILE_CACHE ?? null,
      subCompileCacheDir: subProbe.dir,
      subEnvNodeCompileCache: subProbe.env,
    }));
  });
}
`,
      );
    },
  });
  const current = actor(base, launch);
  assert.ok(current !== undefined);
  await stopChildren(base, owner, (message) => assert.fail(message));
  await waitFor(() => !alive(current), "runner exits and flushes compile cache");
  const shutdown = json(
    fs.readFileSync(path.join(current.directory, `shutdown-${current.token}.json`), "utf8"),
  );
  assert.deepEqual(shutdown["errors"], []);
  return json(fs.readFileSync(probeFile, "utf8"));
}

nodeTest(
  "runner enables native compile cache without env leakage and preserves disabled, preconfigured, and failed-dir semantics",
  async (t) => {
    const parentCacheBefore = getCompileCacheDir();
    const tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(text(process.env["HOME"]), "runner-cc-")),
    );
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    await t.test("default enables compile cache only in worker", async (sub) => {
      const tmpDir = path.join(tmpRoot, "default");
      fs.mkdirSync(tmpDir);
      const probe = await runCompileCacheChild(sub, { TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir });
      assert.equal(getCompileCacheDir(), parentCacheBefore);
      assert.equal(process.env["NODE_COMPILE_CACHE"], undefined);
      assert.equal(probe["envNodeCompileCache"], null);
      assert.equal(probe["subEnvNodeCompileCache"], null);
      assert.equal(probe["subCompileCacheDir"], null);
      const cacheDir = text(probe["compileCacheDir"]);
      assert.ok(cacheDir.startsWith(`${path.join(tmpDir, "node-compile-cache")}${path.sep}`));
      assert.equal(hasRegularFiles(cacheDir), true);
    });

    await t.test("preserves preconfigured NODE_COMPILE_CACHE", async (sub) => {
      const tmpDir = path.join(tmpRoot, "preconfigured-tmp");
      const customCache = path.join(tmpRoot, "custom-cache");
      fs.mkdirSync(tmpDir);
      const probe = await runCompileCacheChild(sub, {
        TMPDIR: tmpDir,
        TEMP: tmpDir,
        TMP: tmpDir,
        NODE_COMPILE_CACHE: customCache,
      });
      assert.equal(probe["envNodeCompileCache"], customCache);
      const cacheDir = text(probe["compileCacheDir"]);
      assert.ok(cacheDir.startsWith(`${customCache}${path.sep}`));
      assert.equal(fs.existsSync(path.join(tmpDir, "node-compile-cache")), false);
      assert.equal(hasRegularFiles(cacheDir), true);
    });

    await t.test("preserves NODE_DISABLE_COMPILE_CACHE", async (sub) => {
      const tmpDir = path.join(tmpRoot, "disabled");
      fs.mkdirSync(tmpDir);
      const probe = await runCompileCacheChild(sub, {
        TMPDIR: tmpDir,
        TEMP: tmpDir,
        TMP: tmpDir,
        NODE_DISABLE_COMPILE_CACHE: "1",
      });
      assert.equal(probe["compileCacheDir"], null);
      assert.equal(fs.existsSync(path.join(tmpDir, "node-compile-cache")), false);
    });

    await t.test("continues cleanly when default cache path is blocked", async (sub) => {
      const tmpDir = path.join(tmpRoot, "blocked");
      fs.mkdirSync(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "node-compile-cache"), "not a directory");
      const probe = await runCompileCacheChild(sub, { TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir });
      assert.equal(probe["compileCacheDir"], null);
    });

    await t.test("standalone headless preflight worker enables compile cache", async (sub) => {
      const tmpDir = path.join(tmpRoot, "preflight");
      const cwd = path.join(tmpDir, "work");
      const agentDir = path.join(tmpDir, "agent");
      const probeFile = path.join(tmpDir, "preflight-probe.json");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
      withCompileCacheEnv(sub, { TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir });
      fs.writeFileSync(
        path.join(agentDir, "extensions", "probe.js"),
        `import * as fs from "node:fs";
import { getCompileCacheDir } from "node:module";
import { fauxProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const model = fauxProvider({ provider: "pf-cache", models: [{ id: "m1", reasoning: false }] });
  pi.registerProvider(model.provider);
  fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({
    compileCacheDir: getCompileCacheDir() ?? null,
    envNodeCompileCache: process.env.NODE_COMPILE_CACHE ?? null,
  }));
}
`,
      );
      const selection = await preflight(
        {
          cwd,
          agentDir,
          sdk: packageRoot(),
          entry: runtimeEntry(),
          owner: "pf-cache",
          trusted: true,
        },
        { kind: "headless", input: { model: "pf-cache/m1" } },
        undefined,
      );
      assert.equal(selection.model.provider, "pf-cache");
      assert.equal(getCompileCacheDir(), parentCacheBefore);
      assert.equal(process.env["NODE_COMPILE_CACHE"], undefined);
      const probe = json(fs.readFileSync(probeFile, "utf8"));
      assert.equal(probe["envNodeCompileCache"], null);
      const cacheDir = text(probe["compileCacheDir"]);
      assert.ok(cacheDir.startsWith(`${path.join(tmpDir, "node-compile-cache")}${path.sep}`));
      assert.equal(hasRegularFiles(cacheDir), true);
    });
  },
);
