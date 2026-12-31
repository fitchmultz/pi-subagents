import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  getBrokerSocketPath,
  prepareBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { sendHubToolRequest } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  at,
  createNativeIntercomReplay,
  registeredTool,
} from "../support/native-intercom-replay.ts";
import { waitFor } from "../support/native-readiness.ts";

const fixture = await createNativeIntercomReplay();

nodeTest(
  "local send cancellation stops only the pending broker operation",
  { timeout: 12_000 },
  async (t) => {
    const { root } = fixture;
    const receiver = new IntercomClient();
    const confirmed = new IntercomClient();
    deferCleanup(t, async () => {
      await receiver.disconnect();
      await confirmed.disconnect();
    });
    await receiver.connect({ cwd: root, name: "held-recipient", model: "fixture" }, "held-peer");
    await confirmed.connect(
      { cwd: root, name: "confirmed-recipient", model: "fixture" },
      "confirmed-peer",
    );

    // Forward real broker traffic, withholding one selected response at a time.
    const broker = getBrokerSocketPath();
    const previous = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const runtime = mkdtempDisposableSync(join(dirname(previous), "i"));
    deferCleanup(t, () => runtime.remove());
    const sockets = new Set<net.Socket>();
    const sends: string[] = [];
    let heldId: string | undefined;
    let heldList: unknown;
    let lookup: { readonly resolveTarget: string | undefined } | undefined;
    let heldReply:
      | {
          readonly matches: (frame: Readonly<Record<string, unknown>>) => boolean;
          readonly resolve: (resume: () => void) => void;
        }
      | undefined;
    const proxy = net.createServer((client) => {
      const upstream = net.connect(broker);
      sockets.add(client).add(upstream);
      const close = () => {
        upstream.destroy();
        client.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      for (const socket of [client, upstream]) {
        socket.on("error", close);
        socket.on("close", close);
      }
      client.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame["type"] === "send") {
            const id = text(record(frame["message"])["id"]);
            sends.push(id);
            if (frame["toId"] === "held-peer") {
              heldId = id;
            }
          } else if (
            frame["type"] === "list" &&
            lookup !== undefined &&
            frame["resolveTarget"] === lookup.resolveTarget &&
            frame["projectLeads"] === undefined &&
            frame["siblings"] === undefined
          ) {
            heldList = frame["requestId"];
            lookup = undefined;
          }
          writeMessage(upstream, frame);
        }, close),
      );
      upstream.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          const forward = () => {
            if (!client.destroyed) {
              writeMessage(client, frame);
            }
          };
          if (heldReply?.matches(frame) === true) {
            let release: (() => void) | undefined = forward;
            heldReply.resolve(() => {
              release?.();
              release = undefined;
            });
            heldReply = undefined;
          } else {
            forward();
          }
        }, close),
      );
    });
    deferCleanup(t, async () => {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
      for (const socket of sockets) {
        socket.destroy();
      }
      await proxy[Symbol.asyncDispose]();
    });
    process.env["PI_INTERCOM_RUNTIME_DIR"] = runtime.path;
    proxy.listen(prepareBrokerSocketPath());
    await once(proxy, "listening");

    const native = await fixture.makeSession(t, "cancel-at-broker");
    const tool = registeredTool(native.session, "intercom");
    const { peer } = createManagedClaudePeer(loadConfig(), "cancel-at-broker-claude", {
      cwd: root,
    });
    deferCleanup(t, () => peer.close());
    await peer.ensureConnected();

    function suspend(type: "sessions" | "delivered", resolveTarget?: string) {
      const held = Promise.withResolvers<() => void>();
      if (type === "sessions") {
        heldList = undefined;
        lookup = { resolveTarget };
      }
      heldReply = {
        matches: (frame) =>
          frame["type"] === type &&
          (type === "sessions"
            ? frame["requestId"] === heldList && frame["more"] !== true
            : frame["messageId"] === heldId),
        resolve: held.resolve,
      };
      return held.promise;
    }

    // Another broker round trip leaves the tested reply withheld while the
    // calling process has an opportunity to settle the cancelled operation.
    async function settlesWhileHeld(
      pending: Promise<unknown>,
      release: () => void,
    ): Promise<unknown> {
      try {
        const result = await Promise.race([
          pending.then((value) => ({ value })),
          receiver.listSessions().then(() => ({ waiting: true })),
        ]);
        assert.ok("value" in result, "cancelled tool still waited for the broker response");
        return result.value;
      } finally {
        release();
        await pending;
      }
    }

    for (const [label, to] of [
      ["named send", "held-recipient"],
      ["exact batch", ["held-peer", "confirmed-peer"]],
    ] as const) {
      await t.test(`cancel target lookup: ${label}`, async () => {
        const abort = new AbortController();
        const withheld = suspend("sessions", typeof to === "string" ? to : undefined);
        const before = sends.length;
        const result = tool.execute(
          "cancel-before-send",
          {
            action: "send",
            to,
            exact: typeof to === "string" ? undefined : true,
            message: "must not be sent",
          },
          abort.signal,
        );
        const release = await withheld;
        abort.abort();
        const cancelled = await settlesWhileHeld(result, release);
        const outcomes =
          typeof to === "string" ? [cancelled] : records(at(cancelled, "details", "results"));
        for (const item of outcomes) {
          assert.equal(at(item, "details", "deliveryUnknown"), false);
          assert.equal(at(item, "details", "accepted"), false);
        }
        assert.equal(sends.length, before);
      });
    }

    for (const host of ["native", "claude", "batch"] as const) {
      await t.test(`cancel handed-off ${host} send`, async () => {
        const abort = new AbortController();
        const withheld = suspend("delivered");
        const delivered = once(receiver, "message");
        const before = sends.length;
        const result =
          host === "claude"
            ? peer.executeTool({ action: "send", to: "held-peer", message: host }, abort.signal)
            : tool.execute(
                host,
                {
                  action: "send",
                  to: host === "batch" ? ["held-peer", "confirmed-peer"] : "held-peer",
                  message: host,
                },
                abort.signal,
              );
        const message = record((await delivered)[1]);
        const release = await withheld;
        if (host === "batch") {
          await waitFor(
            () =>
              native.session.sessionManager
                .getEntries()
                .some(
                  (entry) =>
                    entry.type === "custom" &&
                    entry.customType === "intercom_sent" &&
                    at(entry.data, "recipient") === "confirmed-peer",
                ),
            "the batch's confirmed receipt",
          );
        }
        abort.abort();
        const response = await settlesWhileHeld(result, release);
        const outcomes =
          host === "batch" ? records(at(response, "details", "results")) : [response];
        assert.equal(at(outcomes[0], "details", "deliveryUnknown"), true);
        assert.equal(at(outcomes[0], "details", "messageId"), message["id"]);
        if (host === "batch") {
          assert.equal(at(outcomes[1], "details", "delivered"), true);
          assert.equal(at(outcomes[1], "isError"), false);
        }
        await receiver.listSessions();
        assert.equal(sends.filter((id) => id === message["id"]).length, 1);
        assert.equal(sends.length - before, host === "batch" ? 2 : 1);
      });
    }

    await t.test(
      "MCP cancellation reaches the pending broker send through the hub",
      async (test) => {
        const hub = new ExternalHarnessHub();
        deferCleanup(test, () => hub.close());
        assert.notEqual(await hub.start(), null);
        const send: unknown = Reflect.get(IntercomClient.prototype, "send");
        assert.ok(typeof send === "function");
        const dispatched = Promise.withResolvers<{
          readonly signal: AbortSignal | undefined;
          readonly outcome: Promise<unknown>;
        }>();
        test.mock.method(
          IntercomClient.prototype,
          "send",
          function (this: IntercomClient, ...args: Parameters<IntercomClient["send"]>) {
            const pending: unknown = Reflect.apply(send, this, args);
            assert.ok(pending instanceof Promise);
            if (args[1].text === "cancelled MCP request") {
              dispatched.resolve({
                signal: args[2],
                outcome: pending.catch((error: unknown) => error),
              });
            }
            return pending;
          },
        );
        const abort = new AbortController();
        const withheld = suspend("delivered");
        const delivered = once(receiver, "message");
        const request = sendHubToolRequest(
          {
            type: "tool",
            tool: "intercom",
            harness: "claude",
            args: { action: "send", to: "held-peer", message: "cancelled MCP request" },
            context: { cwd: root, sessionId: "cancel-at-broker-mcp" },
          },
          abort.signal,
        );
        const id = record((await delivered)[1])["id"];
        const release = await withheld;
        try {
          const { signal, outcome } = await dispatched.promise;
          assert.ok(signal, "the hub must forward its tool request signal");
          const closed = once(signal, "abort");
          abort.abort();
          await closed;
          const error = await settlesWhileHeld(outcome, release);
          assert.ok(error instanceof SendError);
          assert.deepEqual(error.outcome, { kind: "unconfirmed", messageId: id });
        } finally {
          abort.abort();
          release();
          await request;
        }
        await receiver.listSessions();
        assert.equal(sends.filter((sent) => sent === id).length, 1);
      },
    );
  },
);
