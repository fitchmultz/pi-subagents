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
import { AUDIT_GENERATION_BYTES } from "../../src/pi-intercom/bridge-audit.ts";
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
    const keyPath = text(config["key"]);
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

    // B5-06: SIGHUP reload suspends audit writes when wake.envFile aliases auditPath (byte-identical)
    // and resumes writing after a safe reload.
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
    const waitForFile = async (path: string, pattern: RegExp) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const content = readFileSync(path, "utf8");
        if (pattern.test(content)) {
          return content;
        }
        await delay(50);
      }
      throw new Error(`Timed out waiting for ${pattern.toString()} in ${path}`);
    };
    await waitForFile(auditPath, /"event":"listening"/);

    const clients = Array.isArray(config["clients"]) ? config["clients"] : [];
    const firstClient = record(clients[0]);
    const aliasedReloadConfig = {
      ...withState,
      clients: [{ ...firstClient, wake: { envFile: auditPath } }],
    };
    const auditBytesBeforeDirectAlias = readFileSync(auditPath);
    const stderrOffsetBeforeDirect = bridge.output().length;
    writeFileSync(configPath, JSON.stringify(aliasedReloadConfig), { mode: 0o600 });
    bridge.child.kill("SIGHUP");
    await bridge.wait(
      /"event":"allowlist_reloaded","result":"failed_closed","reason":"[^"]*must not alias/,
      stderrOffsetBeforeDirect,
    );
    assert.deepEqual(
      readFileSync(auditPath),
      auditBytesBeforeDirectAlias,
      "direct aliased audit file must remain byte-identical across failed reload",
    );

    // Restoring a safe config resumes audit file writes.
    writeFileSync(configPath, JSON.stringify(withState), { mode: 0o600 });
    bridge.child.kill("SIGHUP");
    await waitForFile(auditPath, /"event":"allowlist_reloaded","result":"accepted"/);

    // B5-06: SIGHUP reload with wake.envFile at `${auditPath}.1` at the 8 MiB rotation threshold
    // must keep both the audit file and `.1` backup byte-identical (no write and no rotation).
    const rotAuditPath = join(root, "rot-audit.jsonl");
    const rotBackupPath = `${rotAuditPath}.1`;
    // Leave ~300 bytes below 8 MiB so startup `listening` (~180B) fits without rotating,
    // while a subsequent `failed_closed` (~180B) would cross 8 MiB if audit were not suspended.
    writeFileSync(rotAuditPath, `${"x".repeat(AUDIT_GENERATION_BYTES - 300)}\n`, { mode: 0o600 });
    const rotBridge = start(startEntry, ["--config", configPath, "--audit", rotAuditPath], env);
    children.push(rotBridge);
    await waitForFile(rotAuditPath, /"event":"listening"/);
    assert.equal(existsSync(rotBackupPath), false);

    const backupEnvContents =
      "GROK_WAKE_WEBHOOK_URL=https://example.test/wake\nGROK_WAKE_WEBHOOK_KEY=backup-secret\n";
    writeFileSync(rotBackupPath, backupEnvContents, { mode: 0o600 });
    const rotAuditBefore = readFileSync(rotAuditPath);
    const rotBackupBefore = readFileSync(rotBackupPath);
    const rotStderrOffset = rotBridge.output().length;
    writeFileSync(
      configPath,
      JSON.stringify({
        ...withState,
        clients: [{ ...firstClient, wake: { envFile: rotBackupPath } }],
      }),
      { mode: 0o600 },
    );
    rotBridge.child.kill("SIGHUP");
    await rotBridge.wait(
      /"event":"allowlist_reloaded","result":"failed_closed","reason":"[^"]*must not alias/,
      rotStderrOffset,
    );
    assert.deepEqual(
      readFileSync(rotAuditPath),
      rotAuditBefore,
      "audit file must stay byte-identical when .1 backup alias suspends writes",
    );
    assert.deepEqual(
      readFileSync(rotBackupPath),
      rotBackupBefore,
      ".1 protected backup must remain byte-identical across 8 MiB threshold",
    );

    // B5-06: changed-port SIGHUP with wake.envFile at `${auditPath}.1` at the 8 MiB rotation threshold
    // must still detect the alias BEFORE sameListener() throws and keep both files byte-identical.
    const portChangeAuditPath = join(root, "port-change-audit.jsonl");
    const portChangeBackupPath = `${portChangeAuditPath}.1`;
    writeFileSync(configPath, JSON.stringify(withState), { mode: 0o600 });
    writeFileSync(portChangeAuditPath, `${"x".repeat(AUDIT_GENERATION_BYTES - 300)}\n`, {
      mode: 0o600,
    });
    const portBridge = start(
      startEntry,
      ["--config", configPath, "--audit", portChangeAuditPath],
      env,
    );
    children.push(portBridge);
    await waitForFile(portChangeAuditPath, /"event":"listening"/);
    assert.equal(existsSync(portChangeBackupPath), false);

    writeFileSync(portChangeBackupPath, backupEnvContents, { mode: 0o600 });
    const portAuditBefore = readFileSync(portChangeAuditPath);
    const portBackupBefore = readFileSync(portChangeBackupPath);
    const portStderrOffset = portBridge.output().length;
    const currentPort = typeof config["port"] === "number" ? config["port"] : 0;
    writeFileSync(
      configPath,
      JSON.stringify({
        ...withState,
        port: currentPort + 1,
        clients: [{ ...firstClient, wake: { envFile: portChangeBackupPath } }],
      }),
      { mode: 0o600 },
    );
    portBridge.child.kill("SIGHUP");
    await portBridge.wait(
      /"event":"allowlist_reloaded","result":"failed_closed","reason":"[^"]*must not alias/,
      portStderrOffset,
    );
    assert.deepEqual(
      readFileSync(portChangeAuditPath),
      portAuditBefore,
      "changed-port reload must suspend audit writes when .1 aliases a candidate wake credential",
    );
    assert.deepEqual(
      readFileSync(portChangeBackupPath),
      portBackupBefore,
      "changed-port reload must leave .1 backup credential byte-identical across 8 MiB threshold",
    );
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
    assert.equal(after.body["ok"], true);
  },
);
