import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { executeExternalIntercomTool } from "../../src/pi-intercom/harness/peer-tools.ts";
import { executeSendBatch } from "../../src/pi-intercom/outbound-batch.ts";
import { toolText } from "../../src/pi-intercom/tool-arguments.ts";
import { executeLastTool } from "../../src/pi-intercom/tools.ts";
import type { Message } from "../../src/pi-intercom/types.ts";
import { json, numberValue, record, records, text } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import { entry, runNode, startBroker } from "../support/pi-intercom-broker.ts";
import {
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";
import { connectRawPeer, runRemoteCli } from "../support/pi-intercom-broker-harness.ts";

const base = { cwd: "/fixture", model: "fixture" };
const recovering = /reconnecting after a broker upgrade/;

function client(t: TestContext): IntercomClient {
  const peer = new IntercomClient();
  peer.on("error", () => undefined);
  deferCleanup(t, () => peer.disconnect());
  return peer;
}

async function upgrade(t: TestContext): Promise<void> {
  const receipt = json((await runNode(process.execPath, [entry, "--upgrade"])).stdout);
  assert.equal(receipt["status"], "upgraded");
  stopReplacement(t, numberValue(receipt["pid"]));
}

function fixtureSsh(t: TestContext): () => Record<string, unknown>[] {
  const home = text(process.env["HOME"]);
  const cli = join(
    home,
    ".pi/agent/git/github.com/fitchmultz/pi-subagents/dist/pi-intercom/remote-cli.js",
  );
  const bin = join(home, "bin");
  mkdirSync(dirname(cli), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(dirname(cli), "package.json"), '{"type":"module"}\n');
  const source = pathToFileURL(resolve("src/pi-intercom/remote-cli.ts")).href;
  writeFileSync(cli, `import ${JSON.stringify(source)};\n`);
  writeFileSync(
    join(bin, "ssh"),
    `#!/usr/bin/env bash
for command do :; done
tee -a "$HOME/wire" | /bin/sh -c "$command"
status=\${PIPESTATUS[1]}
printf '\\n' >> "$HOME/wire"
exit "$status"
`,
    { mode: 0o700 },
  );
  setTestEnv(t, { PATH: `${bin}:${text(process.env["PATH"])}` });
  return () =>
    readFileSync(join(home, "wire"), "utf8").trim().split("\n").filter(Boolean).map(json);
}

nodeTest(
  "native and legacy confirmed batches keep ready exact routes in a partial roster",
  async (t) => {
    isolateUpgrade(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const exited = once(old, "exit");
    const sender = client(t);
    const ready = client(t);
    const registration = { ...base, name: "shared-handle" };
    const id = "Ready-Peer";
    const lateId = "Returning-Peer";
    const delivered: string[] = [];
    ready.on("message", (_sender: unknown, message: Message) =>
      delivered.push(message.content.text),
    );
    ready.on("last_request", (request: { requestId: string }) => {
      ready.respondLast(request.requestId, {
        session: { ...registration, id },
        text: "ready history",
        entryId: "ready-page",
        offset: 0,
        totalLength: 13,
      });
    });
    await sender.connect(base, "caller-send");
    await ready.connect(registration, id);
    await connectRawPeer(t, { register: { session: registration, requestedId: lateId } });
    await upgrade(t);
    await exited;
    await sender.disconnect();
    await ready.disconnect();
    await sender.connect(base, "caller-send");
    await ready.connect(registration, id);
    assert.equal((await sender.discoverSessions()).recovery?.reconnecting, 1);

    const wire = fixtureSsh(t);
    const devices = new RemoteDevices({ device: "home", otherDevices: ["peer"] }, false);
    const confirmation: string[][] = [];
    const localAlias = "shared-handle";
    const remoteAlias = `${localAlias}@peer`;
    const recipient = `${id}@peer`;
    const discoverLocal = t.mock.method(sender, "discoverSessions");
    const sent = await executeSendBatch(
      [id, `${id}@HOME`, localAlias, recipient, `${id}@PEER`, remoteAlias],
      {
        active: sender,
        devices,
        options: { text: "confirmed batch" },
        signal: undefined,
        from: undefined,
        intent: { isReply: (address) => address === recipient },
        accepted: (_to, _receipt, peer) => toolText("accepted", { peer }),
        confirm: async (targets): Promise<undefined> => {
          confirmation.push([...targets]);
        },
      },
    );
    const localDiscoveries = discoverLocal.mock.callCount();
    const preflight = wire();
    const last = await executeLastTool(sender, devices, {
      action: "last",
      to: [id, localAlias, recipient, remoteAlias],
    });
    const external = await executeExternalIntercomTool(
      {
        devices,
        ensureConnected: async () => sender,
        wakeStatusNote: () => "",
        queuedInboundCount: () => 0,
        setWorkingOn: () => undefined,
        markActivity: () => undefined,
        syncPresence: () => undefined,
      },
      { action: "send", to: [id, recipient, lateId], exact: true, message: "harness reply" },
      undefined,
    );
    const direct = await runRemoteCli({
      version: 1,
      origin: "home",
      command: "send-exact",
      to: id,
      device: "peer",
      from: { ...base, name: "legacy sender", id: "legacy-sender" },
      message: { text: "scalar", messageId: "scalar-id" },
    });
    const sendItem = (command: string, to: string, messageId: string) => ({
      command,
      to,
      device: "peer",
      from: { ...base, name: "legacy sender", id: "legacy-sender" },
      message: { text: messageId, messageId },
    });
    const rest = records(
      (
        await runRemoteCli({
          version: 1,
          origin: "home",
          command: "batch",
          requests: [
            sendItem("send-exact", id, "exact-legacy"),
            sendItem("send-exact", id, "duplicate-legacy"),
            sendItem("send", localAlias, "alias-legacy"),
            sendItem("send-exact", lateId, "waiting-legacy"),
            { command: "last", to: id, exact: true, query: {} },
            { command: "last", to: localAlias, query: {} },
            sendItem("send", id.toLowerCase(), "folded-legacy"),
            sendItem("send", id.slice(0, -1), "prefix-legacy"),
          ],
        })
      )["results"],
    );
    await ready.listSessions(id); // Observe all earlier deliveries on the recipient's socket.
    assert.equal((await sender.discoverSessions()).recovery?.reconnecting, 1);

    assert.deepEqual(confirmation, [[id, recipient]]);
    assert.equal(localDiscoveries, 1);
    assert.equal(sent.content[0]?.text.match(/reconnecting after a broker upgrade/gu)?.length, 2);
    assert.equal(last.content[0]?.text.match(/reconnecting after a broker upgrade/gu)?.length, 2);
    const requests = records(preflight[1]?.["requests"]);
    assert.deepEqual(
      records(sent.details?.["results"]).map((row) => [
        row["to"],
        row["isError"],
        record(row["details"])["peer"],
      ]),
      [
        [id, false, id],
        [localAlias, true, undefined],
        [recipient, false, recipient],
        [remoteAlias, true, undefined],
      ],
    );
    assert.deepEqual(
      preflight.map(({ command, recovery }) => [command, recovery]),
      [
        ["list", 1],
        ["batch", undefined],
      ],
    );
    assert.deepEqual(
      requests.map(({ command, to }) => [command, to]),
      [["send-exact", id]],
    );
    assert.deepEqual(
      records(last.details?.["results"]).map((row) => [
        row["to"],
        row["isError"],
        record(row["details"])["text"],
      ]),
      [
        [id, false, "ready history"],
        [localAlias, true, undefined],
        [recipient, false, "ready history"],
        [remoteAlias, true, undefined],
      ],
    );
    assert.equal(record(direct["receipt"])["accepted"], true);
    assert.deepEqual(
      records(external.details?.["results"]).map(({ to, isError }) => [to, isError]),
      [
        [id, false],
        [recipient, false],
        [lateId, true],
      ],
    );
    assert.equal(record(rest[0]?.["receipt"])["accepted"], true);
    assert.match(text(rest[1]?.["error"]), /Duplicate batch target/);
    for (const index of [2, 3, 5, 6, 7]) {
      assert.match(text(rest[index]?.["error"]), recovering);
    }
    assert.equal(record(rest[4]?.["result"])["text"], "ready history");
    assert.deepEqual(delivered.toSorted(), [
      "confirmed batch",
      "confirmed batch",
      "exact-legacy",
      "harness reply",
      "harness reply",
      "scalar",
    ]);
  },
);
