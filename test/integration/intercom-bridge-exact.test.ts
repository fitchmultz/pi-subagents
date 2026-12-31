import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import {
  createMessageReader,
  encodeFrame,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerRuntimeDir, getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import type { UnknownRecord } from "../../src/shared/unknown.ts";
import { json, numberValue, readJson, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { nextMessage, repo } from "../support/intercom-bridge-integration.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";

// Let the real broker receive requests normally, but gate one frame to place a peer
// change or transport failure exactly between two otherwise adjacent operations.
async function brokerRelay(t: TestContext) {
  const sockets = new Set<Socket>();
  type Frame = { readonly packet: UnknownRecord; readonly destination: Socket };
  let latch: { readonly type: string; readonly receive: (frame: Frame) => void } | undefined;
  const server = createServer((bridge) => {
    const broker = connect(getBrokerSocketPath());
    for (const [from, destination] of [
      [bridge, broker],
      [broker, bridge],
    ] as const) {
      sockets.add(from);
      from.on("error", () => from.destroy());
      from.once("close", () => {
        sockets.delete(from);
        destination.destroy();
      });
      from.on(
        "data",
        createMessageReader(
          (value) => {
            const packet = record(value);
            if (latch !== undefined && packet["type"] === latch.type) {
              const { receive } = latch;
              latch = undefined;
              receive({ packet, destination });
            } else {
              writeMessage(destination, packet);
            }
          },
          () => from.destroy(),
        ),
      );
    }
  });
  const runtime = join(getBrokerRuntimeDir(), "relay");
  mkdirSync(runtime, { mode: 0o700 });
  deferCleanup(t, async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
  });
  server.listen(join(runtime, "broker.sock"));
  await once(server, "listening");
  return {
    runtime,
    hold(type: string): Promise<Frame> {
      assert.equal(latch, undefined);
      const { promise, resolve } = Promise.withResolvers<Frame>();
      latch = { type, receive: resolve };
      return promise;
    },
  };
}

nodeTest(
  "HTTPS pins a listed identity through selection and broker dispatch",
  { timeout: 20000 },
  async (t) => {
    isolatedAgent(t);
    const cwd = text(process.env["HOME"]);
    const keys = join(cwd, "keys");
    const { stdout } = await exec(process.execPath, [
      join(repo, "scripts/intercom-bridge-credentials.mjs"),
      "init",
      keys,
      "bridge-client",
      "--cwd",
      cwd,
      "--port",
      "0",
    ]);
    const credential = parseCredential(json(stdout));
    const configPath = join(keys, "config.json");
    const config = record(readJson(configPath));
    delete config["stateDir"];
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    await startBroker(t);
    const relay = await brokerRelay(t);
    const bridge = start("src/pi-intercom/bridge.ts", ["--config", configPath], {
      ...process.env,
      PI_INTERCOM_RUNTIME_DIR: relay.runtime,
    });
    deferCleanup(t, () => stop(bridge.child));
    const { api, url } = await bridgeApi(bridge, credential);
    const cliEnv = {
      ...process.env,
      INTERCOM_BRIDGE_URL: url,
      INTERCOM_BRIDGE_CA: credential.ca,
      INTERCOM_BRIDGE_CERT: credential.cert,
      INTERCOM_BRIDGE_KEY: credential.key,
    };
    const cli = async (...args: readonly string[]) =>
      json(
        (
          await exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), ...args], {
            env: cliEnv,
          })
        ).stdout,
      );
    const register = async (id: string, name: string) => {
      const client = new IntercomClient();
      deferCleanup(t, () => client.disconnect());
      client.on("last_request", ({ requestId, query }: ReturnType<typeof lastRequest>) => {
        assert.ok(!("messageId" in query));
        const { offset = 0, limit = name.length } = query;
        const page = name.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        client.respondLast(requestId, {
          session: { id, name, cwd, model: "fixture" },
          entryId: "fixture-entry",
          text: page,
          offset,
          totalLength: name.length,
          ...(nextOffset < name.length ? { nextOffset } : {}),
        });
      });
      await client.connect({ name, cwd, model: "fixture" }, id);
      assert.equal(client.sessionId, id);
      return client;
    };
    const id = "worker01";
    const original = await register(id, "original");
    const child = new IntercomClient();
    deferCleanup(t, () => child.disconnect());
    await child.connect(
      { name: "child", cwd, model: "fixture", parentSessionId: id, rootSessionId: id },
      "worker-child",
    );
    const listed = (await api("list")).body;
    const peer = records(listed["sessions"]).find((row) => row["name"] === "original");
    assert.equal(peer?.["id"], id);
    await t.test("cancelling HTTPS discovery leaves an admitted history read intact", async () => {
      const heldPage = relay.hold("last_response");
      const reading = api("last", { to: id, exact: true });
      const page = await Promise.race([
        heldPage,
        reading.then(({ status }) => assert.fail(`History returned ${status} before cancellation`)),
      ]);

      const heldList = relay.hold("list");
      const controller = new AbortController();
      const listing = assert.rejects(api("list", undefined, { signal: controller.signal }), {
        name: "AbortError",
      });
      await Promise.race([
        heldList,
        listing.then(() => assert.fail("List cancelled before admission")),
      ]);
      const offset = bridge.output().length;
      controller.abort();
      await listing;
      await bridge.wait(/"event":"request"[^\n]*"result":"client_aborted"/u, offset);

      if (!page.destination.destroyed) {
        writeMessage(page.destination, page.packet);
      }
      const { body, status } = await reading;
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(record(body["session"])["id"], id);
    });
    const input = (route: string, to: string, exact?: unknown) => ({
      to,
      exact,
      ...(route === "send" ? { message: "hello" } : {}),
    });
    for (const route of ["send", "last"]) {
      for (const [to, exact, expected] of [
        ["original", true, "peer_offline"],
        [id.toUpperCase(), true, "peer_offline"],
        [` ${id} `, true, "peer_offline"],
        [text(child.sessionId), true, "peer_offline"],
        [text(listed["sessionId"]), true, "self_target"],
        [id, "true", "invalid_input"],
      ] as const) {
        const response = await api(route, input(route, to, exact));
        assert.equal(record(response.body["error"])["code"], expected);
      }
    }
    const incoming = nextMessage(original);
    const sent = await api("send", { ...input("send", id, true), messageId: " receipt-01 " });
    assert.equal(sent.status, 200);
    assert.equal(sent.body["recipient"], id);
    assert.equal(sent.body["accepted"], true);
    assert.equal(sent.body["id"], " receipt-01 ");
    assert.equal((await incoming).message.id, sent.body["id"]);
    assert.equal(record((await api("last", { to: id, exact: true })).body["session"])["id"], id);

    // The late broker fallback would select this peer by name.
    const replacement = await register(`${id}-replacement`, id);
    const first = await cli("last", "--to", "original", "--limit", "3");
    const firstId = text(record(first["session"])["id"]);
    assert.equal(firstId, id);
    assert.equal(first["text"], "ori");
    const continuation = [
      "last",
      "--to",
      firstId,
      "--entry-id",
      text(first["entryId"]),
      "--offset",
      String(numberValue(first["nextOffset"])),
    ];
    await t.test("CLI continues a history page on the exact peer ID", async () => {
      const next = await cli(...continuation, "--exact");
      assert.equal(record(next["session"])["id"], id);
      assert.equal(next["entryId"], first["entryId"]);
      assert.equal(next["text"], "ginal");
    });
    for (const [route, frame, exact] of [
      ["send", "send", true],
      ["last", "last_request", true],
      ["send", "send", undefined],
      ["last", "last_request", undefined],
    ] as const) {
      const pinned = original.isConnected() ? original : await register(id, "original");
      const forwarded = relay.hold(frame);
      const response = api(route, input(route, exact === true ? id : " original ", exact));
      const held = await Promise.race([
        forwarded,
        response.then(({ body }) => assert.fail(JSON.stringify(body))),
      ]);
      await pinned.disconnect();
      assert.ok(!(await replacement.listSessions()).some((row) => row.id === id));
      writeMessage(held.destination, held.packet);
      const { body, status } = await response;
      if (route === "send") {
        assert.equal(status, 409, JSON.stringify(body));
        const fault = record(body["error"]);
        assert.equal(fault["code"], "delivery_failed");
        assert.equal(fault["accepted"], false);
        assert.equal(fault["deliveryUnknown"], undefined);
        assert.equal(body["recipient"], undefined);
      } else {
        assert.equal(typeof body["error"], "string");
        assert.equal(body["session"], undefined);
      }
      assert.equal(held.packet["toId"], id);
      assert.equal(
        record((await api(route, input(route, id, true))).body["error"])["code"],
        "peer_offline",
      );
    }
    const replacementId = text(replacement.sessionId);
    await t.test(
      "CLI exact continuation cannot read a replacement with the same entry ID",
      async () => {
        const fallback = await cli(...continuation);
        assert.equal(record(fallback["session"])["id"], replacementId);
        assert.equal(fallback["entryId"], first["entryId"]);
        assert.equal(fallback["text"], "ker01");
        await assert.rejects(cli(...continuation, "--exact"), /"code": "peer_offline"/u);
      },
    );
    await t.test(
      "CLI exact send refuses a stale ID while ordinary names still resolve",
      async () => {
        const ordinaryIncoming = nextMessage(replacement);
        const ordinary = await cli("send", "--to", id, "--message", "name lookup");
        assert.equal(ordinary["recipient"], replacementId);
        assert.equal((await ordinaryIncoming).message.content.text, "name lookup");
        await assert.rejects(
          cli("send", "--to", id, "--exact", "--message", "stale ID"),
          /"code": "peer_offline"/u,
        );

        const pinnedIncoming = nextMessage(replacement);
        const pinned = await cli(
          "send",
          "--to",
          replacementId,
          "--exact",
          "--message",
          "full ID",
          "--id",
          " pinned message ",
        );
        assert.equal(pinned["accepted"], true);
        assert.equal(pinned["recipient"], replacementId);
        assert.equal(pinned["id"], " pinned message ");
        assert.equal((await pinnedIncoming).message.id, pinned["id"]);
      },
    );
    const alias = await register(nativePeerId(id), "native");
    const aliasId = text(alias.sessionId);
    for (const route of ["send", "last"]) {
      for (const [to, exact] of [
        [` ${id} `, false],
        [aliasId, true],
      ] as const) {
        const { status, body } = await api(route, input(route, to, exact));
        assert.equal(status, 200);
        assert.equal(route === "send" ? body["recipient"] : record(body["session"])["id"], aliasId);
      }
      assert.equal(
        record((await api(route, input(route, id, true))).body["error"])["code"],
        "peer_offline",
      );
    }

    await t.test("HTTPS chooses literal IDs and still rejects wrong-case ambiguity", async () => {
      await register("CasePeer-ID", "mixed case");
      await register("casepeer-id", "lowercase");
      const send = await api("send", input("send", "CasePeer-ID"));
      const last = await api("last", input("last", "casepeer-id"));
      assert.deepEqual(
        [send.status, send.body["recipient"], last.status, last.body["text"]],
        [200, "CasePeer-ID", 200, "lowercase"],
      );
      for (const route of ["send", "last"]) {
        const ambiguous = await api(route, input(route, "CASEPEER-ID"));
        assert.equal(ambiguous.status, 409);
        assert.equal(record(ambiguous.body["error"])["code"], "ambiguous_target");
      }
    });
    await t.test("HTTPS chooses a literal ID before the raw native alias", async () => {
      await register(id, "literal");
      const send = await api("send", input("send", id));
      const last = await api("last", input("last", id));
      assert.deepEqual(
        [send.status, send.body["recipient"], last.status, last.body["text"]],
        [200, id, 200, "literal"],
      );
    });

    for (const mode of ["broker_disconnected", "broker_unavailable", "shutting_down"]) {
      await t.test(`keeps delivery uncertain after ${mode}`, async () => {
        const offset = bridge.output().length;
        const received = nextMessage(replacement);
        const held = relay.hold("delivered");
        const response = api("send", {
          to: replacement.sessionId,
          exact: true,
          message: mode,
          messageId: mode,
        }).then(
          (result) => ({ result }),
          (transportError: unknown) => ({ transportError }),
        );
        const ack = await Promise.race([
          held,
          response.then((outcome) => assert.fail(JSON.stringify(outcome))),
        ]);
        assert.equal(ack.packet["messageId"], mode);
        assert.equal((await received).message.id, mode);
        if (mode !== "shutting_down") {
          if (mode === "broker_disconnected") {
            ack.destination.destroy();
          } else {
            // A genuine acknowledgement can resolve the send immediately before
            // a protocol failure closes the broker connection in the same read.
            ack.destination.write(
              Buffer.concat([encodeFrame(JSON.stringify(ack.packet)), encodeFrame("null")]),
            );
          }
          const outcome = await response;
          assert.ok("result" in outcome);
          assert.equal(outcome.result.status, 503);
          const fault = record(outcome.result.body["error"]);
          assert.equal(fault["code"], mode);
          assert.equal(fault["id"], mode);
          assert.equal(fault["deliveryUnknown"], true);
        } else {
          await stop(bridge.child);
          assert.ok("transportError" in (await response), "shutdown still closes the HTTPS socket");
          assert.equal(bridge.child.exitCode, 0);
          assert.equal(
            (await replacement.listSessions()).some((row) => row.id === replacement.sessionId),
            true,
          );
        }
        await bridge.wait(
          new RegExp(`"event":"request"[^\\n]*"result":"${mode}","deliveryUnknown":true`),
          offset,
        );
      });
    }
  },
);
