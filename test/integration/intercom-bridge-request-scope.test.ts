import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest } from "node:test";
import {
  bridgeApi,
  exec,
  parseCredential,
  start,
  stop,
  type Credential,
} from "../support/intercom-bridge.ts";
import { assertDefined, json, readJson, record } from "../support/assertions.ts";
import { getBrokerRuntimeDir, getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";

const repo = resolve(import.meta.dirname, "../..");

function partialAckSocket(port: number, credential: Credential): Promise<TLSSocket> {
  const options: ConnectionOptions = {
    host: "127.0.0.1",
    port,
    ca: readFileSync(credential.ca),
    cert: readFileSync(credential.cert),
    key: readFileSync(credential.key),
    rejectUnauthorized: true,
  };
  return new Promise((resolveSocket, reject) => {
    const socket = connectTls(options, () => {
      socket.write(
        'POST /v1/ack HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{"ids":[',
        (error) => (error ? reject(error) : resolveSocket(socket)),
      );
    });
    socket.once("error", reject);
  });
}

nodeTest(
  "aborting a POST during body upload releases its slot without closing the session",
  { timeout: 20000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pib-request-scope-"));
    const env = {
      ...process.env,
      HOME: root,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      PI_CODING_AGENT_DIR: join(root, "agent"),
    };
    const keys = join(root, "keys");
    const children: ReturnType<typeof start>[] = [];
    const sockets: TLSSocket[] = [];
    t.after(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      for (const child of children) {
        await stop(child.child);
      }
      rmSync(root, { recursive: true, force: true });
    });
    const credential = parseCredential(
      json(
        (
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
          )
        ).stdout,
      ),
    );
    const configPath = join(keys, "config.json");
    const config = record(readJson(configPath));
    config["port"] = 0;
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const bridge = start("src/pi-intercom/bridge.ts", ["--config", configPath], env);
    children.push(bridge);
    const { url, api } = await bridgeApi(bridge, credential);
    const port = Number(new URL(url).port);

    for (let index = 0; index < 8; index++) {
      sockets.push(await partialAckSocket(port, credential));
    }
    const deadline = performance.now() + 5000;
    for (;;) {
      const probe = await api("ack", { ids: "invalid" });
      if (probe.status === 429) {
        assert.equal(record(probe.body["error"])["code"], "too_many_requests");
        break;
      }
      assert.equal(probe.status, 400);
      assert.equal(record(probe.body["error"])["code"], "invalid_input");
      assert.ok(performance.now() < deadline, "body reads must hold all eight request slots");
      await delay(5);
    }
    const first = sockets.shift();
    assertDefined(first);
    const offset = bridge.output().length;
    first.destroy();
    await bridge.wait(/"event":"request"[^\n]*"result":"client_aborted"/, offset);
    for (;;) {
      const probe = await api("ack", { ids: "invalid" });
      if (probe.status === 400) {
        assert.equal(record(probe.body["error"])["code"], "invalid_input");
        break;
      }
      assert.equal(probe.status, 429);
      assert.ok(performance.now() < deadline, "aborted body must release its request slot");
      await delay(5);
    }
    assert.ok(
      !bridge.output().slice(offset).includes('"event":"session_closed"'),
      "aborting during body upload must not retire the session",
    );
    await stop(bridge.child);
    assert.equal(existsSync(getBrokerSocketPath()), false, "the test must not spawn a broker");
    assert.equal(existsSync(join(getBrokerRuntimeDir(), "broker.pid")), false);
  },
);
