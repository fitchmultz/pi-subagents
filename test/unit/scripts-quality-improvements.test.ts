import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { runDetached } from "../../scripts/process-cancellation.mjs";
import { isolatedSmokeEnv } from "../../scripts/smoke-env.mjs";

const scripts = new URL("../../scripts/", import.meta.url);

nodeTest(
  "detached capture limits each pipe in bytes and waits for overflow shutdown",
  async (t) => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-output-limit-"));
    const run = (source: string, ...args: string[]) =>
      runDetached(process.execPath, ["-e", source, ...args], {
        signal: t.signal,
        timeout: 8000,
        maxBuffer: 8,
        stdio: ["ignore", "pipe", "pipe"],
      });

    const atLimit = await run("process.stdout.write('éééé'); process.stderr.write('éééé');");
    assert.equal(atLimit.status, 0);
    assert.equal(atLimit.stdout, "éééé");
    assert.equal(atLimit.stderr, "éééé");

    for (const [pipe, fd] of [
      ["stdout", 1],
      ["stderr", 2],
    ] as const) {
      const stopped = join(fixture.path, pipe);
      await assert.rejects(
        run(
          `const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeSync(${fd}, "still writing during shutdown");
  fs.writeFileSync(process.argv[1], "stopped");
  process.exit(0);
});
fs.writeSync(${fd}, "ééééé");
setInterval(() => {}, 1000);`,
          stopped,
        ),
        new RegExp(`${pipe} exceeded the output limit \\(8 bytes\\)`),
      );
      if (process.platform !== "win32") {
        assert.equal(readFileSync(stopped, "utf8"), "stopped");
      }
    }
  },
);

nodeTest("smoke environment removes host settings and honors explicit overrides", (t) => {
  for (const key of [
    "CODEX_HOME",
    "NODE_OPTIONS",
    "PI_FORK_DIR",
    "PI_HOST_INDEX",
    "PI_HOST_CUSTOM",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CUSTOM_DIR",
  ]) {
    const before = process.env[key];
    process.env[key] = `/ambient/${key}`;
    t.after(() => {
      if (before === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = before;
      }
    });
  }
  const env = isolatedSmokeEnv({
    home: "/test/home",
    agentDir: "/test/agent",
    runtimeDir: "/test/run",
    extra: { PI_HOST_INDEX: "/explicit/index", XDG_CACHE_HOME: "/explicit/cache" },
  });
  assert.equal(env["PI_HOST_INDEX"], "/explicit/index");
  assert.equal(env["XDG_CACHE_HOME"], "/explicit/cache");
  assert.equal(env["XDG_CONFIG_HOME"], join("/test/home", ".config"));
  for (const key of [
    "CODEX_HOME",
    "NODE_OPTIONS",
    "PI_FORK_DIR",
    "PI_HOST_CUSTOM",
    "XDG_RUNTIME_DIR",
    "XDG_CUSTOM_DIR",
  ]) {
    assert.equal(env[key], undefined, key);
  }
});

nodeTest(
  "prepare retains the install error when temporary compiler removal also fails",
  { skip: process.platform === "android" },
  () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-prepare-error-"));
    const install = join(fixture.path, "npm.mjs");
    const fault = join(fixture.path, "fault.mjs");
    writeFileSync(join(fixture.path, "package.json"), '{"devDependencies":{"typescript":"6.0.0"}}');
    writeFileSync(install, 'console.error("fixture install failure"); process.exit(24);');
    writeFileSync(
      fault,
      `import fs from "node:fs/promises";
import { basename } from "node:path";
import { syncBuiltinESMExports } from "node:module";
const rm = fs.rm;
fs.rm = (path, options) => {
  if (basename(path).startsWith("pi-subagents-tsc-")) {
    throw new Error("fixture cleanup failure");
  }
  return rm(path, options);
};
syncBuiltinESMExports();`,
    );
    const result = spawnSync(
      process.execPath,
      ["--import", fault, fileURLToPath(new URL("prepare.mjs", scripts))],
      {
        cwd: fixture.path,
        env: {
          ...process.env,
          TMPDIR: fixture.path,
          TEMP: fixture.path,
          TMP: fixture.path,
          npm_execpath: install,
          npm_config_omit: "dev",
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Could not remove .*fixture cleanup failure/);
    assert.match(result.stderr, /fixture install failure/);
    assert.ok(readdirSync(fixture.path).some((name) => name.startsWith("pi-subagents-tsc-")));
  },
);

nodeTest(
  "Linux linter downloads retry transient faults but not bad HTTP status or checksum",
  () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-linter-download-"));
    const preload = join(fixture.path, "fetch.mjs");
    writeFileSync(
      preload,
      `Object.defineProperty(process, "platform", { value: "linux" });
let attempt = 0;
globalThis.fetch = async (url, { signal } = {}) => {
  if (!(signal instanceof AbortSignal)) throw new Error("missing fetch timeout");
  console.log(++attempt);
  if (process.env.DOWNLOAD_CASE === "missing") return new Response(null, { status: 404 });
  if (process.env.DOWNLOAD_CASE === "busy") return new Response(null, { status: 503 });
  if (attempt === 1) {
    return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("fixture connection lost reading body")); }
    }));
  }
  if (attempt === 2) return new Response(null, { status: 429 });
  return new Response("wrong checksum");
};`,
    );
    const entry = new URL("../../.github/scripts/install-linux-linters.mjs", import.meta.url);
    for (const [scenario, attempts, diagnostic] of [
      ["missing", "1", /HTTP 404/],
      ["busy", "1\n2\n3", /HTTP 503/],
      ["checksum", "1\n2\n3", /Checksum mismatch/],
    ] as const) {
      const result = spawnSync(process.execPath, ["--import", preload, fileURLToPath(entry)], {
        cwd: fixture.path,
        env: { ...process.env, DOWNLOAD_CASE: scenario },
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout.trim().replaceAll("\r", ""), attempts);
      assert.match(result.stderr, diagnostic);
      assert.equal(existsSync(join(fixture.path, "node_modules")), false);
    }
  },
);
