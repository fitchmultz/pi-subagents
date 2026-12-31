import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  await run("init", dir, "grok-bot", "--cwd", root, "--port", "0");
  const config = record(readJson(configPath));
  assert.equal(config["port"], 0);
  const [client] = records(config["clients"]);
  assert.ok(client !== undefined, "expected the initialized client");
  const wake = { envFile: join(root, "wake.env") };
  client["wake"] = wake;
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });

  const rotated = await run("issue", dir, "GROK-BOT");
  const afterIssue = records(record(readJson(configPath))["clients"]);
  assert.equal(afterIssue.length, 1, "a case variant replaces the existing identity");
  const [issued] = afterIssue;
  assert.ok(issued !== undefined, "expected the issued client");
  assert.equal(issued["name"], "GROK-BOT");
  assert.equal(issued["cwd"], root, "issue preserves the existing local cwd");
  assert.equal(issued["fingerprint256"], text(rotated["fingerprint256"]));
  assert.deepEqual(issued["wake"], wake, "issue preserves the existing wake policy");

  await run("revoke", dir, "grok-bot");
  assert.deepEqual(records(record(readJson(configPath))["clients"]), []);

  const duplicated = record(readJson(configPath));
  duplicated["clients"] = [
    { fingerprint256: "1".repeat(64), name: "Dup", cwd: root, wake: { envFile: "/first" } },
    { fingerprint256: "2".repeat(64), name: "dup", cwd: root, wake: { envFile: "/second" } },
  ];
  writeFileSync(configPath, JSON.stringify(duplicated), { mode: 0o600 });
  await run("renew-server", dir, "--days", "30");
  const consolidated = records(record(readJson(configPath))["clients"]);
  assert.equal(consolidated.length, 1, "duplicate case variants are consolidated on write");
  const [single] = consolidated;
  assert.ok(single !== undefined, "expected one consolidated client");
  assert.equal(single["name"], "dup");
  assert.equal(single["fingerprint256"], "2".repeat(64));
  assert.deepEqual(single["wake"], { envFile: "/second" });
});

nodeTest("credential options require decimal ports and certificate lifetimes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [flag, values] of [
    ["--port", ["", "00", "1e3", "0x1234", " 9443", "65536"]],
    ["--days", ["0", "07", "1e2", "0x10", " 7", "3651"]],
  ] as const) {
    for (const value of values) {
      const dir = join(root, "keys");
      await assert.rejects(
        exec(process.execPath, [tool, "init", dir, `${flag}=${value}`]),
        /Invalid arguments/,
        `${flag}=${JSON.stringify(value)}`,
      );
      assert.equal(existsSync(dir), false, "invalid arguments must not generate credentials");
    }
  }
});

nodeTest("failed config publication rolls back only this command's credentials", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-rollback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "keys");
  const configPath = join(dir, "config.json");
  const fault = join(root, "fail-config.mjs");
  writeFileSync(
    fault,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(configPath)}) {
    throw new Error("fixture config rename failed");
  }
  return rename(from, to);
};
syncBuiltinESMExports();`,
  );
  const failPublish = (action: string, ...args: string[]) =>
    assert.rejects(
      exec(process.execPath, ["--import", fault, tool, action, dir, ...args]),
      /fixture config rename failed/,
    );

  await failPublish("init");
  assert.equal(existsSync(dir), false);
  await exec(process.execPath, [tool, "init", dir]);
  const files = readdirSync(dir).sort();
  const config = readJson(configPath);
  await failPublish("issue", "new-client");
  assert.deepEqual(readdirSync(dir).sort(), files);
  await failPublish("renew-server");
  assert.deepEqual(readdirSync(dir).sort(), files);
  assert.deepEqual(readJson(configPath), config);

  // Once the config is visible, even a failed directory flush must leave the new pair usable.
  writeFileSync(
    fault,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to === ${JSON.stringify(configPath)}) {
    fs.fsyncSync = () => { throw new Error("fixture directory flush failed"); };
    syncBuiltinESMExports();
  }
};
syncBuiltinESMExports();`,
  );
  await assert.rejects(
    exec(process.execPath, ["--import", fault, tool, "renew-server", dir]),
    /fixture directory flush failed/,
  );
  const updated = record(readJson(configPath));
  for (const field of ["cert", "key"]) {
    assert.notEqual(updated[field], record(config)[field]);
    assert.ok(existsSync(text(updated[field])));
  }
});

nodeTest(
  "failed signing removes new credentials and leaves installed credentials intact",
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pib-credentials-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "keys");
    await exec(process.execPath, [tool, "init", dir]);
    const before = readdirSync(dir).sort();
    const configPath = join(dir, "config.json");
    const config = readJson(configPath);
    const shim = join(root, "openssl");
    writeFileSync(
      shim,
      `#!/bin/sh
if [ "$1" = "x509" ]; then
  for arg do output="$arg"; done
  printf 'partial certificate\\n' > "$output"
  echo 'fixture signing failed' >&2
  exit 1
fi
exec openssl "$@"
`,
      { mode: 0o700 },
    );
    await assert.rejects(
      exec(process.execPath, [tool, "issue", dir, "new-client"], {
        env: { ...process.env, OPENSSL: shim },
      }),
      /fixture signing failed/,
    );
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.deepEqual(readJson(configPath), config);
  },
);
