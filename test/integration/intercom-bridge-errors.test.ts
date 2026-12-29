import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { exec, start, stop } from "../support/intercom-bridge.ts";
import { readJson, record } from "../support/assertions.ts";

const repo = resolve(import.meta.dirname, "../..");
const entry = join(repo, "src/pi-intercom/bridge.ts");
const startEntry = "src/pi-intercom/bridge.ts";

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    PI_CODING_AGENT_DIR: join(root, "agent"),
  };
}

nodeTest("bridge startup prints the underlying error reason", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-errors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = join(root, "a".repeat(190), "b".repeat(190), "c".repeat(190), "missing.json");
  assert.ok(missing.length > 512, "the startup failure reason exceeds the former detail cap");
  const error = await exec(process.execPath, [entry, "--config", missing], {
    env: isolatedEnv(root),
  }).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /ENOENT/);
  assert.ok(
    error.message.includes(`open '${missing}'`),
    "startup retains the complete error reason",
  );
  assert.match(error.message, /Bridge startup failed/);
});

nodeTest("reload and listener failures log their error reasons", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-errors-"));
  const env = isolatedEnv(root);
  const keys = join(root, "keys");
  const children: ReturnType<typeof start>[] = [];
  t.after(async () => {
    for (const child of children) {
      await stop(child.child);
    }
    rmSync(root, { recursive: true, force: true });
  });
  await exec(
    process.execPath,
    [
      join(repo, "scripts/intercom-bridge-credentials.mjs"),
      "init",
      keys,
      "client",
      "--cwd",
      root,
      "--port",
      "0",
    ],
    { env },
  );
  const configPath = join(keys, "config.json");
  const config = record(readJson(configPath));
  const bridge = start(startEntry, ["--config", configPath], env);
  children.push(bridge);
  await bridge.wait(/"event":"listening"/);
  const offset = bridge.output().length;
  writeFileSync(configPath, '{"clients":', { mode: 0o600 });
  bridge.child.kill("SIGHUP");
  await bridge.wait(/"result":"failed_closed","reason":"[^"]*JSON/, offset);

  const portServer = createServer();
  portServer.listen(0, "127.0.0.1");
  await once(portServer, "listening");
  const address = portServer.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  t.after(
    () =>
      new Promise<void>((resolveClose) => {
        portServer.close(() => resolveClose());
      }),
  );
  const fixed = { ...config, port };
  writeFileSync(configPath, JSON.stringify(fixed), { mode: 0o600 });
  const conflicting = start(startEntry, ["--config", configPath], env);
  children.push(conflicting);
  await conflicting.wait(
    /"event":"server_error","result":"listener_failed","reason":"[^"]*EADDRINUSE/,
  );
  assert.deepEqual(
    await once(conflicting.child, "close", {
      signal: AbortSignal.timeout(5000),
    }),
    [1, null],
  );
});
