import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as nodeIt } from "node:test";
import { fileURLToPath } from "node:url";

nodeIt("runs explicit tests and their child processes against a built fork checkout", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "ps fork "));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const agent = join(checkout, "packages/coding-agent");
  const ai = join(checkout, "packages/ai");
  const typebox = join(checkout, "node_modules/typebox");
  const index = join(agent, "dist/index.js");
  const cli = join(agent, "dist/cli.js");
  mkdirSync(join(agent, "dist"), { recursive: true });
  mkdirSync(ai);
  mkdirSync(typebox, { recursive: true });
  writeFileSync(
    join(agent, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "0.0.0",
      type: "module",
      exports: "./dist/index.js",
      bin: { pi: "dist/cli.js" },
    }),
  );
  writeFileSync(index, "export default 'fork SDK';");
  writeFileSync(
    join(ai, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-ai",
      type: "module",
      exports: { "./models": "./models.js" },
    }),
  );
  writeFileSync(join(ai, "models.js"), "export default 'fork models';");
  writeFileSync(
    join(typebox, "package.json"),
    JSON.stringify({
      name: "typebox",
      type: "module",
      exports: { ".": "./index.js", "./value": "./value.js" },
    }),
  );
  writeFileSync(join(typebox, "index.js"), "export default 'fork typebox';");
  writeFileSync(join(typebox, "value.js"), "export default 'fork typebox value';");
  const assertHost = `
import assert from "node:assert/strict";
import sdk from "@earendil-works/pi-coding-agent";
import models from "@earendil-works/pi-ai/models";
import tb from "typebox";
import tbValue from "typebox/value";
assert.equal(sdk, "fork SDK");
assert.equal(models, "fork models");
assert.equal(tb, "fork typebox");
assert.equal(tbValue, "fork typebox value");
assert.equal(globalThis.existingPreload, true);
assert.equal(process.env.PI_COMPAT_HOST, "fork");
`;
  writeFileSync(
    cli,
    `if (process.argv.includes("--build-info")) {
  console.log(JSON.stringify({
    package: { name: "@earendil-works/pi-coding-agent", version: "0.0.0", path: ${JSON.stringify(agent)} },
    fork: { commit: "deadbeef" },
  }));
  process.exit(0);
}
const assert = (await import("node:assert/strict")).default;
const sdk = (await import("@earendil-works/pi-coding-agent")).default;
const models = (await import("@earendil-works/pi-ai/models")).default;
const tb = (await import("typebox")).default;
const tbValue = (await import("typebox/value")).default;
assert.equal(sdk, "fork SDK");
assert.equal(models, "fork models");
assert.equal(tb, "fork typebox");
assert.equal(tbValue, "fork typebox value");
assert.equal(globalThis.existingPreload, true);
assert.equal(process.env.PI_COMPAT_HOST, "fork");`,
  );
  // Keep the explicit test outside the fixture's package scope to exercise redirected imports.
  const probe = join(checkout, "probe.mjs");
  writeFileSync(
    probe,
    `${assertHost}
import { realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
assert.equal(process.env.PI_HOST_INDEX, realpathSync(${JSON.stringify(index)}));
assert.equal(process.env.PI_HOST_CLI, realpathSync(${JSON.stringify(cli)}));
assert.equal(process.env.PI_PACKAGE_DIR, realpathSync(${JSON.stringify(agent)}));
const env = { ...process.env };
delete env.PI_PACKAGE_DIR;
const child = spawnSync(process.execPath, [process.env.PI_HOST_CLI], { env, encoding: "utf8" });
assert.equal(child.status, 0, child.stderr);
`,
  );

  const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: "--import=data:text/javascript,globalThis.existingPreload=true",
  };
  // Run the CLI as npm would, outside the parent Node test runner's child mode.
  delete env["NODE_TEST_CONTEXT"];
  const result = spawnSync(
    process.execPath,
    [runner, "unit", "--fork", "--fork-dir", checkout, probe],
    {
      cwd: checkout,
      encoding: "utf8",
      env,
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Fitch Pi 0\.0\.0 \(deadbeef\)/);

  // Official Pi (no --build-info support) must be rejected regardless of what node_modules holds,
  // and probing it must not write into the caller's PI_CODING_AGENT_DIR.
  const officialDir = join(checkout, "official-host");
  mkdirSync(join(officialDir, "dist"), { recursive: true });
  writeFileSync(
    join(officialDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.9.0",
      type: "module",
      exports: "./dist/index.js",
      bin: { pi: "dist/cli.js" },
    }),
  );
  writeFileSync(join(officialDir, "dist/index.js"), "export default 'official SDK';");
  writeFileSync(
    join(officialDir, "dist/cli.js"),
    `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (agentDir) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), "{}");
}
console.error("Error: Unknown option: --build-info");
process.exit(1);`,
  );
  const callerAgentDir = join(checkout, "caller-agent");
  const officialRejected = spawnSync(
    process.execPath,
    [runner, "unit", "--fork-dir", officialDir, probe],
    { cwd: checkout, encoding: "utf8", env: { ...env, PI_CODING_AGENT_DIR: callerAgentDir } },
  );
  assert.equal(officialRejected.status, 1);
  assert.match(officialRejected.stderr, /not a Fitch Pi build/);
  assert.equal(existsSync(callerAgentDir), false);

  // --fork-dir without --fork must still take effect and reject invalid directories.
  const missingDir = spawnSync(
    process.execPath,
    [runner, "unit", "--fork-dir", join(checkout, "does-not-exist"), probe],
    { cwd: checkout, encoding: "utf8", env },
  );
  assert.equal(missingDir.status, 1);

  // Local --fork is restricted to unit tests.
  const integrationRejected = spawnSync(
    process.execPath,
    [runner, "integration", "--fork", "--fork-dir", checkout],
    { cwd: checkout, encoding: "utf8", env },
  );
  assert.equal(integrationRejected.status, 2);
  assert.match(integrationRejected.stderr, /unit tests only/);

  // Official non-fork lanes must never inherit Fitch Pi package or managed control env vars.
  const envProbe = join(checkout, "env-probe.mjs");
  writeFileSync(
    envProbe,
    `import assert from "node:assert/strict";
for (const key of [
  "PI_PACKAGE_DIR",
  "PI_WORKING_SESSION_LAUNCH",
  "PI_WORKING_SESSION_WORKER",
  "PI_WORKING_SESSION_SOCKET",
  "PI_WORKING_SESSION_EXIT_PATH",
  "PI_RESTART_HANDOFF",
  "PI_RESTART_SOCKET",
  "PI_MANAGED_CLI",
  "PI_MANAGED_PROTOCOL",
  "PI_MANAGED_INVOCATION",
  "PI_MANAGED_WORKER",
  "PI_ROAM_TOKEN",
  "PI_ROAM_HOST",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_CUSTOM_HOME",
]) {
  assert.equal(process.env[key], undefined, key + " must be stripped");
}
assert.equal(process.env.PI_MANAGED_INSTALL_ROOT, "/opt/fitch-pi");
`,
  );
  const officialClean = spawnSync(process.execPath, [runner, "unit", envProbe], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      ...env,
      PI_PACKAGE_DIR: agent,
      PI_WORKING_SESSION_LAUNCH: "1",
      PI_WORKING_SESSION_WORKER: "1",
      PI_WORKING_SESSION_SOCKET: "/tmp/ws.sock",
      PI_WORKING_SESSION_EXIT_PATH: "/tmp/ws.exit",
      PI_RESTART_HANDOFF: "1",
      PI_RESTART_SOCKET: "/tmp/restart.sock",
      PI_MANAGED_CLI: "/opt/fitch-pi/bin/pi",
      PI_MANAGED_PROTOCOL: "1",
      PI_MANAGED_INVOCATION: "inv-1",
      PI_MANAGED_WORKER: "w-1",
      PI_ROAM_TOKEN: "secret",
      PI_ROAM_HOST: "roam.local",
      PI_MANAGED_INSTALL_ROOT: "/opt/fitch-pi",
      CODEX_HOME: "/ambient/codex",
      XDG_CONFIG_HOME: "/ambient/config",
      XDG_CACHE_HOME: "/ambient/cache",
      XDG_CUSTOM_HOME: "/ambient/custom",
    },
  });
  assert.equal(officialClean.status, 0, officialClean.stdout + officialClean.stderr);
});

nodeIt("rejects explicit unit globs that match no files", () => {
  const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));
  const pattern = "test/unit/does-not-exist-*.test.ts";
  const env = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  const result = spawnSync(process.execPath, [runner, "unit", pattern], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /No unit test files matched: test\/unit\/does-not-exist-\*\.test\.ts/,
  );
});

nodeIt(
  "fork discovery distinguishes a missing pi from an executable permission error",
  { skip: process.platform === "win32" },
  (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ps-fork-probe-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));
    const probe = () =>
      spawnSync(process.execPath, [runner, "unit", "--fork"], {
        cwd: directory,
        env: { PATH: directory },
        encoding: "utf8",
        timeout: 5000,
      });
    const missing = probe();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No Fitch Pi package found/);
    writeFileSync(join(directory, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    const denied = probe();
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /Could not probe pi --build-info: spawnSync pi EACCES/);
  },
);
