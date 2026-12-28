import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { exec } from "../support/intercom-bridge.ts";
import { json, readJson, record, records, text } from "../support/assertions.ts";

const repo = resolve(import.meta.dirname, "../..");
const tool = join(repo, "scripts/intercom-bridge-credentials.mjs");

nodeTest("credential client names match and consolidate case-insensitively", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "keys");
  const configPath = join(dir, "config.json");
  const run = async (...args: string[]) =>
    json((await exec(process.execPath, [tool, ...args])).stdout);
  await run("init", dir, "grok-bot", "--cwd", root);
  const config = record(readJson(configPath));
  const [client] = records(config.clients);
  assert.ok(client !== undefined, "expected the initialized client");
  const wake = { envFile: join(root, "wake.env") };
  client.wake = wake;
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });

  const rotated = await run("issue", dir, "GROK-BOT");
  const afterIssue = records(record(readJson(configPath)).clients);
  assert.equal(afterIssue.length, 1, "a case variant replaces the existing identity");
  const [issued] = afterIssue;
  assert.ok(issued !== undefined, "expected the issued client");
  assert.equal(issued.name, "GROK-BOT");
  assert.equal(issued.cwd, root, "issue preserves the existing local cwd");
  assert.equal(issued.fingerprint256, text(rotated.fingerprint256));
  assert.deepEqual(issued.wake, wake, "issue preserves the existing wake policy");

  await run("revoke", dir, "grok-bot");
  assert.deepEqual(records(record(readJson(configPath)).clients), []);

  const duplicated = record(readJson(configPath));
  duplicated.clients = [
    { fingerprint256: "1".repeat(64), name: "Dup", cwd: root, wake: { envFile: "/first" } },
    { fingerprint256: "2".repeat(64), name: "dup", cwd: root, wake: { envFile: "/second" } },
  ];
  writeFileSync(configPath, JSON.stringify(duplicated), { mode: 0o600 });
  await run("renew-server", dir, "--days", "30");
  const consolidated = records(record(readJson(configPath)).clients);
  assert.equal(consolidated.length, 1, "duplicate case variants are consolidated on write");
  const [single] = consolidated;
  assert.ok(single !== undefined, "expected one consolidated client");
  assert.equal(single.name, "dup");
  assert.equal(single.fingerprint256, "2".repeat(64));
  assert.deepEqual(single.wake, { envFile: "/second" });
});
