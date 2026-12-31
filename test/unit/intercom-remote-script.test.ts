import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { exec } from "../support/intercom-bridge.ts";
import { json, record, text } from "../support/assertions.ts";

const repo = resolve(import.meta.dirname, "../..");
const script = join(repo, "scripts/intercom-remote.mjs");
const send = ["send", "--to", "peer", "--message", "hello"];

async function runError(
  args: readonly string[],
  status: number,
  overrides: Readonly<NodeJS.ProcessEnv> = {},
) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("INTERCOM_BRIDGE_")) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...env, ...overrides },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    stderr += data;
  });
  await once(child, "close");
  assert.equal(child.exitCode, status, stderr);
  return record(json(stderr)["error"]);
}

function assertLocalError(error: Awaited<ReturnType<typeof runError>>) {
  assert.equal(error["code"], "local_error");
  assert.equal(error["deliveryUnknown"], false);
  assert.equal(Object.hasOwn(error, "delivery"), false);
}

await test("remote helper accepts the maximum Node timer and rejects invalid deadlines", async () => {
  for (const timeout of ["0", "", "1.5", "2147483648"]) {
    const error = await runError(["list"], 2, { INTERCOM_BRIDGE_TIMEOUT_MS: timeout });
    assert.equal(error["code"], "invalid_arguments");
    assert.match(text(error["message"]), /1 to 2147483647/u);
  }
  assertLocalError(await runError(send, 1, { INTERCOM_BRIDGE_TIMEOUT_MS: "2147483647" }));
});

await test("remote helper validates --exact with other action options", async () => {
  for (const [args, expected] of [
    [["list", "--exact"], /Unexpected arguments for this action/u],
    [["last", "--to", "peer", "--exact", "--exact"], /--exact must not be repeated/u],
  ] as const) {
    const error = await runError(args, 2);
    assert.equal(error["code"], "invalid_arguments");
    assert.match(text(error["message"]), expected);
  }
});

await test("only mutations with a request handed off to the bridge have unknown delivery", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "pib-remote-"));
  const keys = join(fixture.path, "keys");
  await exec(
    process.execPath,
    [
      join(repo, "scripts/intercom-bridge-credentials.mjs"),
      "init",
      keys,
      "client",
      "--cwd",
      fixture.path,
      "--port",
      "0",
    ],
    { env: { ...process.env, HOME: fixture.path } },
  );
  const config = record(json(readFileSync(join(keys, "config.json"), "utf8")));
  const received: string[] = [];
  await using server = createServer(
    { cert: readFileSync(text(config["cert"])), key: readFileSync(text(config["key"])) },
    (req, res) => {
      received.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end("not json");
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const env = {
    INTERCOM_BRIDGE_URL: `https://127.0.0.1:${address.port}`,
    INTERCOM_BRIDGE_CA: text(config["ca"]),
    INTERCOM_BRIDGE_CERT: text(config["cert"]),
    INTERCOM_BRIDGE_KEY: text(config["key"]),
  };
  const corrupt = join(fixture.path, "corrupt.pem");
  writeFileSync(corrupt, "not valid pem", { mode: 0o600 });
  for (const field of ["CERT", "KEY"]) {
    assertLocalError(await runError(send, 1, { ...env, [`INTERCOM_BRIDGE_${field}`]: corrupt }));
  }
  assert.deepEqual(received, []);

  const unrelatedCa = join(fixture.path, "unrelated-ca.pem");
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(fixture.path, "unrelated-ca.key"),
    "-out",
    unrelatedCa,
    "-subj",
    "/CN=Unrelated Test CA",
    "-days",
    "1",
  ]);
  const bundleCa = join(fixture.path, "bundle-ca.pem");
  writeFileSync(
    bundleCa,
    readFileSync(unrelatedCa, "utf8") + readFileSync(env.INTERCOM_BRIDGE_CA, "utf8"),
    { mode: 0o600 },
  );
  for (const [args, mutating, overrides] of [
    [["list"], false, { INTERCOM_BRIDGE_CA: bundleCa }],
    [["last", "--to", "peer", "--limit", "4"], false, {}],
    [send, true, {}],
    [["ack", "message-id"], true, {}],
  ] as const) {
    const error = await runError(args, 1, { ...env, ...overrides });
    assert.equal(error["code"], "transport_error");
    assert.equal(error["message"], "Bridge returned invalid JSON.");
    assert.equal(error["deliveryUnknown"], mutating);
    if (mutating) {
      assert.equal(error["delivery"], "unknown; do not blindly retry mutations");
    } else {
      assert.equal(Object.hasOwn(error, "delivery"), false);
    }
  }
  assert.deepEqual(received, ["/v1/list", "/v1/last", "/v1/send", "/v1/ack"]);
});
