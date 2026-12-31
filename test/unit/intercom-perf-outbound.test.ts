import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session as BridgeSession } from "../../src/pi-intercom/bridge-session.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { IntercomOutbound } from "../../src/pi-intercom/outbound.ts";
import { formatSendReceipt } from "../../src/pi-intercom/outbound-results.ts";
import { nativePeerId, resolveSessionTarget } from "../../src/pi-intercom/session-targets.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { IntercomTools } from "../../src/pi-intercom/tools.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import {
  REPO_ROOT,
  makeTempDir,
  startIsolatedBroker,
  registerDisconnect,
  connectionFixture,
} from "../support/intercom-perf.ts";

nodeDescribe("Intercom outbound routing performance", () => {
  nodeIt(
    "broker resolves exact sessionId in O(1) and devices.send skips listSessions when senderInfo is supplied",
    async (t) => {
      await startIsolatedBroker(t);
      const clients: IntercomClient[] = [];
      for (let i = 0; i < 6; i += 1) {
        const client = new IntercomClient();
        registerDisconnect(t, client);
        await client.connect(
          { name: `peer-${i}`, cwd: REPO_ROOT, model: "fixture", status: "idle" },
          `exact-peer-${i}`,
        );
        clients.push(client);
      }
      const caller = clients[0];
      assert.ok(caller);

      // Exact ID lookup returns strictly the single target session.
      const resolved = await caller.listSessions("exact-peer-4");
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0]?.id, "exact-peer-4");

      // RemoteDevices.send uses explicit `from` without calling sender.listSessions().
      let listCalls = 0;
      const devices = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
      const fakeSender = {
        sessionId: "exact-peer-0",
        listSessions: async () => {
          listCalls += 1;
          return [];
        },
      };
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        devices.send(
          fakeSender,
          { kind: "remote", device: "far", name: "far-main", origin: "home" },
          {
            options: { text: "hello" },
            signal: controller.signal,
            from: { id: "exact-peer-0", name: "peer-0", cwd: REPO_ROOT },
          },
        ),
      );
      assert.equal(listCalls, 0, "devices.send must not call listSessions when `from` is supplied");
    },
  );

  nodeIt(
    "slim send receipts drop SEND_HINT and list limit/offset gives a crisp repair hint",
    () => {
      const receipt = formatSendReceipt("worker", {
        id: "12345678-9abc-def0-1234-56789abcdef0",
        accepted: true,
        delivered: true,
      });
      assert.equal(receipt, "Message sent to worker (12345678)");
      assert.doesNotMatch(receipt, /wakes idle recipients/);

      const listLimitError = validateIntercomArguments({ action: "list", limit: 10 });
      assert.ok(listLimitError !== undefined);
      assert.equal(listLimitError.isError, true);
      assert.equal(
        listLimitError.content[0]?.text,
        'limit/offset apply only to action:"last"; use to or omit children:true to narrow list.',
      );

      const listOffsetError = validateIntercomArguments({ action: "list", offset: 5 });
      assert.ok(listOffsetError !== undefined);
      assert.equal(listOffsetError.isError, true);
      assert.match(
        listOffsetError.content[0]?.text ?? "",
        /limit\/offset apply only to action:"last"/,
      );
    },
  );

  nodeIt(
    "accepted sends survive local failures, but replies never cross the case of an exact ID",
    async (t) => {
      await startIsolatedBroker(t);
      const { native, connection, lifecycle, reporter, config } = await connectionFixture(
        t,
        makeTempDir(t, "ic-send-"),
      );
      const active = await connection.ensure();
      const recipient = new IntercomClient();
      registerDisconnect(t, recipient);
      await recipient.connect({ cwd: REPO_ROOT, model: "fixture" }, "Reply-Peer");
      const outbound = new IntercomOutbound(
        {
          pi: native.pi,
          lifecycle,
          connection,
          devices: new RemoteDevices(config, false),
          journal: { isReply: () => true },
          reporter,
        },
        config,
      );
      const warnings = t.mock.method(reporter, "report", () => undefined);
      let cannotStart = false;
      const record = t.mock.method(native.pi, "appendEntry", (customType: string) => {
        if (cannotStart || customType === "intercom_sent") {
          throw new Error("journal unavailable");
        }
      });
      const status = t.mock.method(connection, "syncStatus", () => {
        throw new Error("presence unavailable");
      });

      const received: Message[] = [];
      recipient.on("message", (_from: SessionInfo, message: Message) => received.push(message));
      const call = { ctx: native.context, signal: undefined };
      const result = await outbound.send(
        active,
        { action: "send", to: "Reply-Peer", message: "exact match" },
        call,
      );
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(result.details?.["delivered"], true);
      const wrongCase = await outbound.send(
        active,
        { action: "send", to: "reply-peer", message: "departed peer" },
        call,
      );
      assert.equal(wrongCase.isError, true);
      assert.equal(wrongCase.details?.["accepted"], false);
      cannotStart = true;
      const blocked = await outbound.send(
        active,
        { action: "send", to: "Reply-Peer", message: "no request boundary" },
        call,
      );
      assert.equal(blocked.details?.["deliveryUnknown"], false);
      assert.match(blocked.content[0]?.text ?? "", /journal unavailable/u);
      await recipient.listSessions();
      assert.deepEqual(
        received.map((message) => [message.id, message.content.text]),
        [[result.details["messageId"], "exact match"]],
      );
      assert.deepEqual(
        record.mock.calls.map(({ arguments: [kind] }) => kind),
        ["intercom_send_start", "intercom_sent", "intercom_send_start"],
      );
      assert.equal(status.mock.callCount(), 1);
      assert.deepEqual(
        warnings.mock.calls.map(({ arguments: [, detail, level] }) => [detail, level]),
        [
          ["Intercom couldn't record the send: journal unavailable", "warning"],
          ["Intercom couldn't update send status: presence unavailable", "warning"],
        ],
      );
    },
  );

  nodeIt("a cancelled or invalid Intercom call never connects", async (t) => {
    const { native, connection, config } = await connectionFixture(t, makeTempDir(t, "ic-last-"));
    const devices = new RemoteDevices(
      { ...config, device: "desk", otherDevices: ["laptop"] },
      false,
    );
    const ensure = t.mock.method(connection, "ensure", async () => {
      throw new Error("broker unavailable");
    });
    const unused = async () => {
      throw new Error("unexpected tool operation");
    };
    const tools = new IntercomTools({
      connection,
      devices,
      outbound: { send: unused },
      inspection: { list: unused, listDevices: unused, status: unused },
    });
    const cancelled = AbortSignal.abort();
    for (const params of [
      { action: "list" },
      { action: "status" },
      { action: "last", to: "worker" },
      { action: "send", to: "worker", message: "hello" },
      { action: "claim", message: "done" },
    ] as const) {
      const stopped = await tools.execute(params, cancelled, native.context);
      assert.equal(stopped.isError, true);
      assert.match(stopped.content[0]?.text ?? "", /cancelled/u);
    }
    for (const action of ["send", "last"] as const) {
      const invalid = await tools.execute(
        { action, to: "   ", ...(action === "send" ? { message: "hello" } : {}) },
        undefined,
        native.context,
      );
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0]?.text ?? "", /nonempty name or ID/u);
    }
    assert.equal(ensure.mock.callCount(), 0);
  });

  nodeIt(
    "the supported client rejects invalid message IDs before a guarded broker send",
    async (t) => {
      await startIsolatedBroker(t);
      const client = await connectIntercom({
        spawn: false,
        session: { cwd: REPO_ROOT, model: "fixture" },
      });
      t.after(() => client.disconnect());
      const send = t.mock.method(IntercomClient.prototype, "send");
      const guard = {
        rootSessionId: "session",
        peerId: "peer",
        incarnation: "incarnation",
        applicationGuard: "application",
      };
      for (const messageId of ["", "two\nlines"]) {
        await assert.rejects(
          client.send("peer", { text: "hello", guard, messageId }),
          /An exact guarded nonblocking send with an original message ID is required/u,
        );
      }
      assert.equal(send.mock.callCount(), 0);
    },
  );

  nodeIt(
    "bridge send prioritizes exact native Pi session ID over a peer using that ID as its display name",
    async (t) => {
      await startIsolatedBroker(t);
      const rawPiSessionId = "native-session-uuid-9876";
      const realTarget = new IntercomClient();
      const impostor = new IntercomClient();
      registerDisconnect(t, realTarget);
      registerDisconnect(t, impostor);

      await realTarget.connect(
        { name: "real-native-peer", cwd: REPO_ROOT, model: "fixture", status: "idle" },
        nativePeerId(rawPiSessionId),
      );
      await impostor.connect(
        { name: rawPiSessionId, cwd: REPO_ROOT, model: "fixture", status: "idle" },
        "impostor-peer-1",
      );

      const deliveredToReal: string[] = [];
      const deliveredToImpostor: string[] = [];
      const realGotMessage = once(realTarget, "message");
      realTarget.on("message", (_from: SessionInfo, message: Message) => {
        deliveredToReal.push(message.content.text);
      });
      impostor.on("message", (_from: SessionInfo, message: Message) => {
        deliveredToImpostor.push(message.content.text);
      });

      const bridge = new BridgeSession(
        {
          allowed: () => true,
          lost: () => undefined,
          retired: () => undefined,
          losses: () => 0,
        },
        {
          name: "bridge-sender",
          fingerprint256: "a".repeat(64),
          cwd: REPO_ROOT,
        },
        Date.now() + 60_000,
      );
      t.after(async () => {
        bridge.close(new Fault(410, "test_done", "test cleanup"));
        await bridge.settled();
      });

      const lookups = t.mock.method(IntercomClient.prototype, "listSessions");
      const controller = new AbortController();
      await bridge.execute(
        { route: "POST /v1/send", to: rawPiSessionId, message: "deliver to native id" },
        {
          requestId: "req-1",
          signal: controller.signal,
          onPeer: () => undefined,
          onEmptyInboxTimeout: () => undefined,
        },
      );

      await realGotMessage;
      assert.deepEqual(
        lookups.mock.calls.map((call) => call.arguments[0]),
        [undefined],
      );
      await impostor.listSessions(); // Socket barrier: any delivery to impostor precedes this reply.
      assert.deepEqual(deliveredToReal, ["deliver to native id"]);
      assert.deepEqual(deliveredToImpostor, []);
    },
  );

  nodeIt(
    "broker exact-ID fast path falls back to ambiguity resolution when case-insensitive session IDs collide",
    async (t) => {
      await startIsolatedBroker(t);
      const caller = new IntercomClient();
      const upper = new IntercomClient();
      const lower = new IntercomClient();
      for (const client of [caller, upper, lower]) {
        registerDisconnect(t, client);
      }

      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };
      await caller.connect({ ...base, name: "caller" }, "caller-case-1");
      await upper.connect({ ...base, name: "upper-peer" }, "Test1234");
      await lower.connect({ ...base, name: "lower-peer" }, "test1234");

      const rowsForUpper = await caller.listSessions("Test1234");
      const resolutionUpper = resolveSessionTarget(rowsForUpper, "Test1234");
      assert.equal(resolutionUpper.status, "ambiguous");
      assert.equal(resolutionUpper.matches.length, 2);

      const rowsForLower = await caller.listSessions("test1234");
      const resolutionLower = resolveSessionTarget(rowsForLower, "test1234");
      assert.equal(resolutionLower.status, "ambiguous");
      assert.equal(resolutionLower.matches.length, 2);

      // Once the colliding peer disconnects, the remaining ID resolves in O(1) to the single match.
      const upperLeft = once(caller, "session_left");
      await upper.disconnect();
      await upperLeft;

      const uniqueRows = await caller.listSessions("test1234");
      assert.equal(uniqueRows.length, 1);
      assert.equal(uniqueRows[0]?.id, "test1234");
    },
  );
});
