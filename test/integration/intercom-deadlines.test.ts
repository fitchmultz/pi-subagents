import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import type { UnknownRecord } from "../../src/shared/unknown.ts";
import { json, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { isolatedAgent, runNode } from "../support/pi-intercom-broker.ts";

const peers = ["first", "second"].map((name) => ({
  id: `peer-${name}`,
  cwd: "/fixture",
  model: "fixture",
  name,
}));

function settings(t: TestContext, listTimeoutMs: number, sendTimeoutMs: number): string {
  isolatedAgent(t);
  const dir = text(process.env["PI_CODING_AGENT_DIR"]);
  const config = join(dir, "intercom");
  mkdirSync(config);
  writeFileSync(join(config, "config.json"), JSON.stringify({ listTimeoutMs, sendTimeoutMs }));
  return dir;
}

function replyAfter(socket: Socket, frame: UnknownRecord, ms: number): void {
  const timer = setTimeout(() => {
    if (!socket.destroyed) {
      writeMessage(socket, frame);
    }
  }, ms).unref();
  socket.once("close", () => clearTimeout(timer));
}

async function broker(
  t: TestContext,
  request: (socket: Socket, frame: UnknownRecord, name: string) => void,
  registrationDelay?: number,
): Promise<void> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let name = "";
    socket.on(
      "data",
      createMessageReader(
        (value) => {
          const frame = record(value);
          if (frame["type"] === "register") {
            name = text(record(frame["session"])["name"]);
            const registration = {
              type: "registered",
              sessionId: frame["requestedId"] ?? name,
              projectLeads: 1,
            };
            if (registrationDelay === undefined) {
              writeMessage(socket, registration);
            } else {
              replyAfter(socket, registration, registrationDelay);
            }
          } else if (frame["type"] === "list" || frame["type"] === "send") {
            request(socket, frame, name);
          }
        },
        () => socket.destroy(),
      ),
    );
  });
  deferCleanup(t, async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
  });
  server.listen(prepareBrokerSocketPath());
  await once(server, "listening");
}

function sessions(socket: Socket, requestId: unknown): void {
  writeMessage(socket, { type: "sessions", requestId, sessions: peers });
}

async function httpsBridge(t: TestContext, root: string, entry = "src/pi-intercom/bridge.ts") {
  const credential = parseCredential(
    json(
      (
        await exec(process.execPath, [
          "scripts/intercom-bridge-credentials.mjs",
          "init",
          join(root, "tls"),
          "fixture-bridge",
          "--cwd",
          root,
          "--port",
          "0",
        ])
      ).stdout,
    ),
  );
  const bridge = start(entry, ["--config", join(root, "tls", "config.json")], process.env);
  deferCleanup(t, () => stop(bridge.child));
  const { api } = await bridgeApi(bridge, credential);
  return { api, bridge };
}

await test(
  "an HTTPS send timeout preserves the active broker connection, but socket loss retires it",
  { timeout: 10_000 },
  async (t) => {
    const root = settings(t, 4_000, 750);
    const dispatched = Promise.withResolvers<Socket>();
    const listed = Promise.withResolvers<() => void>();
    const losingTransport = Promise.withResolvers<Socket>();
    let sendCount = 0;
    let holdList = false;
    await broker(t, (socket, frame) => {
      if (frame["type"] === "send") {
        sendCount++;
        const id = record(frame["message"])["id"];
        if (id === "slow-send") {
          holdList = true;
          dispatched.resolve(socket);
        } else {
          assert.equal(id, "lost-transport");
          losingTransport.resolve(socket);
        }
      } else if (holdList) {
        listed.resolve(() => sessions(socket, frame["requestId"]));
      } else {
        sessions(socket, frame["requestId"]);
      }
    });
    const { api, bridge } = await httpsBridge(t, root);
    assert.equal((await api("register", {})).status, 200);
    const sending = api("send", { to: "first", message: "fixture", messageId: "slow-send" });
    const socket = await dispatched.promise;
    const listing = api("list");
    const finishList = await listed.promise;
    const timedOut = await sending;
    assert.equal(timedOut.status, 504);
    const error = record(timedOut.body["error"]);
    assert.equal(error["code"], "send_unconfirmed");
    assert.equal(error["id"], "slow-send");
    assert.equal(error["deliveryUnknown"], true);
    holdList = false;
    if (!socket.destroyed && socket.writable) {
      writeMessage(socket, { type: "delivered", messageId: "slow-send" });
      finishList();
    }
    const roster = await listing;
    assert.equal(roster.status, 200, JSON.stringify(roster.body));
    assert.deepEqual(
      records(roster.body["sessions"]).map((row) => row["id"]),
      ["peer-first", "peer-second"],
    );
    assert.equal(sendCount, 1);

    const sendingOnSocket = api("send", {
      to: "first",
      message: "fixture",
      messageId: "lost-transport",
    });
    assert.equal(await losingTransport.promise, socket);
    socket.destroy();
    const disconnected = await sendingOnSocket;
    assert.equal(disconnected.status, 503);
    const fault = record(disconnected.body["error"]);
    assert.equal(fault["code"], "broker_disconnected");
    assert.equal(fault["id"], "lost-transport");
    assert.equal(fault["deliveryUnknown"], true);
    await bridge.wait(/"event":"session_closed".*"result":"broker_disconnected"/);
    assert.equal(sendCount, 2, "the uncertain send is not replayed");
  },
);

await test(
  "the HTTPS operation deadline leaves an unread inbox available and the send unconfirmed",
  { timeout: 23_000 },
  async (t) => {
    const root = settings(t, 500, 9_000);
    const dispatched = Promise.withResolvers<Socket>();
    // Cold registration consumes enough of the real 15s HTTP envelope to make
    // it expire before the independent 9s send-ack timer.
    await broker(
      t,
      (socket, frame) => {
        if (frame["type"] === "send") {
          assert.equal(record(frame["message"])["id"], "http-deadline");
          dispatched.resolve(socket);
        } else {
          sessions(socket, frame["requestId"]);
        }
      },
      7_800,
    );
    const { api, bridge } = await httpsBridge(t, root, "test/fixtures/intercom-bridge-inbox.ts");
    const sending = api(
      "send",
      { to: "first", message: "fixture", messageId: "http-deadline" },
      {
        signal: AbortSignal.timeout(20_000),
      },
    );
    const socket = await dispatched.promise;
    const polling = api("inbox?waitMs=10000");
    await bridge.wait(/"event":"fixture_inbox"/);
    const result = await sending;
    assert.equal(result.status, 504);
    const error = record(result.body["error"]);
    assert.equal(error["code"], "request_timeout");
    assert.equal(error["id"], "http-deadline");
    assert.equal(error["deliveryUnknown"], true);
    if (!socket.destroyed && socket.writable) {
      writeMessage(socket, {
        type: "message",
        from: peers[0],
        message: { id: "inbox-notice", timestamp: Date.now(), content: { text: "fixture" } },
      });
    }
    const inbox = await polling;
    assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
    assert.equal(record(records(inbox.body["messages"])[0]?.["message"])["id"], "inbox-notice");
  },
);

await test(
  "the SSH helper uses receiving-device list and send deadlines for direct, lead and batch requests",
  { timeout: 12_000 },
  async (t) => {
    settings(t, 8_000, 120);
    const held: PromiseWithResolvers<void> = Promise.withResolvers();
    const roster: (() => void)[] = [];
    const rosterReaders = new Set([
      "intercom-list@direct",
      "intercom-list@lead",
      "intercom-list@batch",
    ]);
    await broker(t, (socket, frame, name) => {
      if (frame["type"] === "list") {
        if (rosterReaders.delete(name)) {
          if (name === "intercom-list@lead") {
            assert.equal(frame["projectLeads"], true);
            assert.equal(frame["publishTo"], "lead");
          }
          roster.push(() => {
            if (!socket.destroyed) {
              sessions(socket, frame["requestId"]);
            }
          });
          if (rosterReaders.size === 0) {
            held.resolve();
          }
        } else {
          sessions(socket, frame["requestId"]);
        }
        return;
      }
      const messageId = text(record(frame["message"])["id"]);
      const ack = { type: "delivered", messageId };
      if (messageId.endsWith("late")) {
        replyAfter(socket, ack, 400);
      } else {
        writeMessage(socket, ack);
      }
    });
    const cli = async (command: string, origin: string, input: UnknownRecord = {}) => {
      const child = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
        signal: t.signal,
        timeout: 12_000,
      });
      child.child.stdin?.end(JSON.stringify({ version: 1, command, origin, ...input }));
      return json(
        await child.then(
          ({ stdout }) => stdout,
          (error: unknown) => text(record(error)["stdout"]),
        ),
      );
    };
    const send = (to: string, messageId: string) => ({
      command: "send",
      to,
      from: { id: "fixture-sender", name: "fixture", cwd: "/fixture" },
      device: "receiver",
      message: { messageId, text: "fixture" },
    });
    const direct = cli("list", "direct");
    const leads = cli("leads", "lead", { subscribe: true });
    const batch = cli("batch", "batch", {
      requests: [send("first", "batch-late"), send("second", "batch-ok")],
    });
    const sending = cli("send", "send", send("first", "direct-late"));
    async function releaseRoster() {
      await held.promise;
      // Reply after the default 5s deadline, but within the receiving profile's 8s deadline.
      await delay(5_500, undefined, { signal: t.signal });
      for (const publish of roster) {
        publish();
      }
    }
    const [listed, published, batched, sent] = await Promise.all([
      direct,
      leads,
      batch,
      sending,
      releaseRoster(),
    ]);
    const [late, ok] = records(batched["results"]);
    assert.deepEqual(
      {
        lists: [listed, published].map(
          (reply) => reply["error"] ?? records(reply["sessions"]).map((row) => row["id"]),
        ),
        direct:
          sent["error"] === undefined ? sent["receipt"] : [sent["error"], sent["deliveryUnknown"]],
        batchLate: [late?.["error"], late?.["deliveryUnknown"]],
        batchOk: ok?.["receipt"] ?? ok?.["error"],
      },
      {
        lists: [
          ["peer-first", "peer-second"],
          ["peer-first", "peer-second"],
        ],
        direct: ["Send timeout", true],
        batchLate: ["Send timeout", true],
        batchOk: { id: "batch-ok", accepted: true, delivered: true },
      },
    );
  },
);
