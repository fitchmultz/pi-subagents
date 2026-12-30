import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { json, readJson, record, text } from "../support/assertions.ts";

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

nodeTest(
  "bridge loads config before audit, rejects protected audit aliases at startup and reload, and sanitizes U+2028/U+2029",
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pib-b506-"));
    const runtimeDir = mkdtempSync("/tmp/pi-b506-");
    chmodSync(runtimeDir, 0o700);
    const env: NodeJS.ProcessEnv = { ...isolatedEnv(root), PI_INTERCOM_RUNTIME_DIR: runtimeDir };
    const keys = join(root, "keys");
    const children: ReturnType<typeof start>[] = [];
    t.after(async () => {
      for (const child of children) {
        await stop(child.child);
      }
      rmSync(root, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    });

    // B5-08: Unicode line/paragraph separators in startup errors are flattened.
    const unicodeMissing = join(root, "bad\u2028path\u2029config.json");
    const unicodeError = await exec(process.execPath, [entry, "--config", unicodeMissing], {
      env,
    }).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    assert.ok(unicodeError instanceof Error);
    const stderrSection = unicodeError.message.split("stderr:\n")[1] ?? "";
    assert.equal(/[\u2028\u2029]/.test(stderrSection), false);

    // B5-06: invalid config must fail before creating a new audit file.
    const uncreatedAudit = join(root, "never-created.jsonl");
    const badConfig = join(root, "invalid.json");
    writeFileSync(badConfig, "{not-json", { mode: 0o600 });
    await assert.rejects(
      exec(process.execPath, [entry, "--config", badConfig, "--audit", uncreatedAudit], { env }),
    );
    assert.equal(existsSync(uncreatedAudit), false);

    // Initialize real bridge credentials.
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
    const keyPath = text(config.key);
    const originalConfig = readFileSync(configPath, "utf8");
    const originalKey = readFileSync(keyPath, "utf8");

    // B5-06: startup rejects --audit aliasing config.json or key.pem without modifying or unlinking either.
    for (const aliased of [configPath, keyPath]) {
      const aliasError = await exec(
        process.execPath,
        [entry, "--config", configPath, "--audit", aliased],
        { env },
      ).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      assert.ok(aliasError instanceof Error);
      assert.match(aliasError.message, /must not alias/);
    }
    assert.equal(readFileSync(configPath, "utf8"), originalConfig);
    assert.equal(readFileSync(keyPath, "utf8"), originalKey);

    // B5-06: SIGHUP reload rejects newly added wake.envFile aliasing the active audit file without unlinking it.
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const auditPath = join(root, "audit.jsonl");
    writeFileSync(
      auditPath,
      "GROK_WAKE_WEBHOOK_URL=https://example.test/wake\nGROK_WAKE_WEBHOOK_KEY=secret-token\n",
      { mode: 0o600 },
    );
    const withState = { ...config, stateDir };
    writeFileSync(configPath, JSON.stringify(withState), { mode: 0o600 });
    const bridge = start(startEntry, ["--config", configPath, "--audit", auditPath], env);
    children.push(bridge);
    const waitForAudit = async (pattern: RegExp) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const content = readFileSync(auditPath, "utf8");
        if (pattern.test(content)) {
          return content;
        }
        await delay(50);
      }
      throw new Error(`Timed out waiting for ${pattern.toString()} in ${auditPath}`);
    };
    await waitForAudit(/"event":"listening"/);

    const clients = Array.isArray(config.clients) ? config.clients : [];
    const firstClient = record(clients[0]);
    const aliasedReloadConfig = {
      ...withState,
      clients: [{ ...firstClient, wake: { envFile: auditPath } }],
    };
    writeFileSync(configPath, JSON.stringify(aliasedReloadConfig), { mode: 0o600 });
    bridge.child.kill("SIGHUP");
    await waitForAudit(
      /"event":"allowlist_reloaded","result":"failed_closed","reason":"[^"]*must not alias/,
    );
    assert.equal(existsSync(auditPath), true, "aliased audit file must never be unlinked");
  },
);

nodeTest(
  "SIGHUP reload logs wake_rearm storage failure without wiping allowlist or disconnecting non-wake clients",
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pib-b514-"));
    const runtimeDir = mkdtempSync("/tmp/pi-b514-");
    chmodSync(runtimeDir, 0o700);
    const env: NodeJS.ProcessEnv = { ...isolatedEnv(root), PI_INTERCOM_RUNTIME_DIR: runtimeDir };
    const keys = join(root, "keys");
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const children: ReturnType<typeof start>[] = [];
    t.after(async () => {
      for (const child of children) {
        await stop(child.child);
      }
      rmSync(root, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    });

    const initResult = await exec(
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
    writeFileSync(configPath, JSON.stringify({ ...config, stateDir }), { mode: 0o600 });
    const credential = parseCredential(json(initResult.stdout));

    const bridge = start(startEntry, ["--config", configPath], env);
    children.push(bridge);
    const api = await bridgeApi(bridge, credential);
    const before = await api.api("inbox?waitMs=0");
    assert.equal(before.status, 200);

    // Corrupt wake-quota.sqlite permissions so WakeState.rearm() throws on SIGHUP.
    const wakeQuota = join(stateDir, "wake-quota.sqlite");
    chmodSync(wakeQuota, 0o644);
    const offset = bridge.output().length;
    bridge.child.kill("SIGHUP");
    await bridge.wait(/"event":"wake_rearm","result":"storage_failed"/, offset);
    await bridge.wait(/"event":"allowlist_reloaded","result":"accepted"/, offset);

    // Non-wake client stays authorized and healthy after the wake-rearm storage error.
    const after = await api.api("inbox?waitMs=0");
    assert.equal(after.status, 200);
    assert.equal(after.body.ok, true);
  },
);
