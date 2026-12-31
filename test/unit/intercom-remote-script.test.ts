import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { exec } from "../support/intercom-bridge.ts";
import { json, record, text } from "../support/assertions.ts";

const repo = resolve(import.meta.dirname, "../..");
const script = join(repo, "scripts/intercom-remote.mjs");

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("INTERCOM_BRIDGE_")) {
      delete env[key];
    }
  }
  return env;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: readonly string[], env: Readonly<NodeJS.ProcessEnv>): Promise<RunResult> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [script, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      stderr += data;
    });
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

nodeTest("remote helper rejects deadlines that cannot be represented by a Node timer", async () => {
  for (const timeout of ["0", "", "1.5", "2147483648"]) {
    const result = await run(["list"], { ...cleanEnv(), INTERCOM_BRIDGE_TIMEOUT_MS: timeout });
    assert.equal(result.code, 2);
    assert.match(text(record(json(result.stderr)["error"])["message"]), /1 to 2147483647/u);
  }
  const accepted = await run(["list"], {
    ...cleanEnv(),
    INTERCOM_BRIDGE_TIMEOUT_MS: "2147483647",
  });
  assert.equal(record(json(accepted.stderr)["error"])["code"], "local_error");
});

nodeTest("remote helper validates --exact with other action options", async () => {
  for (const [args, expected] of [
    [["list", "--exact"], /Unexpected arguments for this action/u],
    [["last", "--to", "peer", "--exact", "--exact"], /--exact must not be repeated/u],
  ] as const) {
    const result = await run(args, cleanEnv());
    assert.equal(result.code, 2);
    const error = record(json(result.stderr)["error"]);
    assert.equal(error["code"], "invalid_arguments");
    assert.match(text(error["message"]), expected);
  }
});

nodeTest("local TLS validation failures are known-config errors", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-remote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = await run(["list"], cleanEnv());
  assert.equal(missing.code, 1);
  const missingError = record(json(missing.stderr)["error"]);
  assert.equal(missingError["code"], "local_error");
  assert.equal(missingError["deliveryUnknown"], false);
  assert.equal(Object.hasOwn(missingError, "delivery"), false);

  const files: Record<string, string> = {};
  for (const field of ["CA", "CERT", "KEY"]) {
    const path = join(root, `${field.toLowerCase()}.pem`);
    writeFileSync(path, "not valid pem", { mode: 0o600 });
    files[field] = path;
  }
  const malformed = await run(["send", "--to", "peer", "--message", "hello"], {
    ...cleanEnv(),
    INTERCOM_BRIDGE_CA: files["CA"],
    INTERCOM_BRIDGE_CERT: files["CERT"],
    INTERCOM_BRIDGE_KEY: files["KEY"],
  });
  assert.equal(malformed.code, 1);
  const malformedError = record(json(malformed.stderr)["error"]);
  assert.equal(malformedError["code"], "local_error");
  assert.equal(malformedError["deliveryUnknown"], false);
  assert.equal(Object.hasOwn(malformedError, "delivery"), false);
});

nodeTest("deliveryUnknown is true only for mutating requests after handoff", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-remote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keys = join(root, "keys");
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
    { env: { ...cleanEnv(), HOME: root } },
  );
  const config = record(json(readFileSync(join(keys, "config.json"), "utf8")));
  const server = createServer(
    { cert: readFileSync(text(config["cert"])), key: readFileSync(text(config["key"])) },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("not json");
    },
  );
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const env = {
    ...cleanEnv(),
    INTERCOM_BRIDGE_URL: `https://127.0.0.1:${address.port}`,
    INTERCOM_BRIDGE_CA: text(config["ca"]),
    INTERCOM_BRIDGE_CERT: text(config["cert"]),
    INTERCOM_BRIDGE_KEY: text(config["key"]),
  };
  for (const field of ["CERT", "KEY"]) {
    const corrupt = join(root, `corrupt-${field.toLowerCase()}.pem`);
    writeFileSync(corrupt, "not valid pem", { mode: 0o600 });
    const result = await run(["list"], { ...env, [`INTERCOM_BRIDGE_${field}`]: corrupt });
    assert.equal(result.code, 1);
    const error = record(json(result.stderr)["error"]);
    assert.equal(error["code"], "local_error");
    assert.equal(error["deliveryUnknown"], false);
    assert.equal(Object.hasOwn(error, "delivery"), false);
  }
  const unrelatedCa = join(root, "unrelated-ca.pem");
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(root, "unrelated-ca.key"),
    "-out",
    unrelatedCa,
    "-subj",
    "/CN=Unrelated Test CA",
    "-days",
    "1",
  ]);
  const bundleCa = join(root, "bundle-ca.pem");
  writeFileSync(
    bundleCa,
    `${readFileSync(unrelatedCa, "utf8")}${readFileSync(text(config["ca"]), "utf8")}`,
    { mode: 0o600 },
  );
  const bundled = await run(["list"], { ...env, INTERCOM_BRIDGE_CA: bundleCa });
  assert.equal(bundled.code, 1);
  const bundleError = record(json(bundled.stderr)["error"]);
  assert.equal(bundleError["code"], "transport_error");
  assert.equal(bundleError["message"], "Bridge returned invalid JSON.");

  for (const args of [["list"], ["last", "--to", "peer", "--limit", "4"]]) {
    const listed = await run(args, env);
    assert.equal(listed.code, 1);
    const listError = record(json(listed.stderr)["error"]);
    assert.equal(listError["code"], "transport_error");
    assert.equal(listError["deliveryUnknown"], false);
    assert.equal(Object.hasOwn(listError, "delivery"), false);
  }

  for (const args of [
    ["send", "--to", "peer", "--message", "hello"],
    ["ack", "message-id"],
  ]) {
    const result = await run(args, env);
    assert.equal(result.code, 1);
    const error = record(json(result.stderr)["error"]);
    assert.equal(error["code"], "transport_error");
    assert.equal(error["deliveryUnknown"], true);
    assert.equal(error["delivery"], "unknown; do not blindly retry mutations");
  }
});
