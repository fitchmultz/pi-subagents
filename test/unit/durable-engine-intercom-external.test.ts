import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { Json, SubagentsHostAdapters } from "../../src/durable/index.ts";
import { text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "rich external sends record an intent before forwarding exact targets and attachments",
  async () => {
    const sent: unknown[] = [];
    let loaded = true;
    const h = memory({
      hostAdapters: () =>
        loaded
          ? {
              externalTransport: {
                send: async () => assert.fail("Unexpected legacy send"),
                sendMessage: async (input) => {
                  assert.ok(h.memos.has("6:external.intent"));
                  sent.push(input);
                  return { accepted: true, delivered: false, queued: true };
                },
              },
            }
          : undefined,
    });
    const payload = {
      to: "away",
      device: "desk",
      exact: true,
      message: "see",
      attachments: [{ type: "snippet", name: "sample", content: "abc", language: "ts" }],
    };
    const send = () => h.execution("intercom", { action: "send", external: true, ...payload }, 6);
    const first = await send();
    assert.equal(first.output["queued"], true);
    assert.equal(first.isError, undefined);
    assert.deepEqual(first.details, { action: "send", targetLabel: "away", status: "queued" });
    for (const available of [true, false]) {
      loaded = available;
      const replay = await send();
      assert.deepEqual(replay.output, first.output);
      assert.deepEqual(replay.details, first.details);
    }
    assert.deepEqual(sent, [{ ...payload, operationId: 6, conversationId: 1 }]);
  },
);

nodeTest(
  "external send replays acknowledgments, refusals, and uncertainty after unloading the bridge",
  async () => {
    let live: SubagentsHostAdapters | undefined;
    const h = memory({ hostAdapters: () => live });
    const availability = async () =>
      (await h.call("intercom", { action: "status" }))["externalTransport"];
    const args = { action: "send", external: true, to: "Editor", message: "Hi", exact: false };
    const send = (id: number) => h.execution("intercom", args, id);
    assert.equal(await availability(), false);

    const scenarios: {
      receipt: Json | undefined;
      status: "sent" | "failed" | "uncertain";
      legacy?: true;
    }[] = [
      { receipt: { receipt: "ok" }, status: "sent", legacy: true },
      { receipt: { ok: false }, status: "failed", legacy: true },
      {
        receipt: { accepted: false, delivered: false, reason: "offline" },
        status: "failed",
        legacy: true,
      },
      { receipt: { error: "offline" }, status: "failed" },
      { receipt: { status: "failed" }, status: "failed" },
      { receipt: { status: "uncertain" }, status: "uncertain" },
      { receipt: { status: "uncertain", error: "connection lost" }, status: "uncertain" },
      {
        receipt: {
          accepted: false,
          delivered: false,
          id: "send-8",
          deliveryUnknown: true,
          reason: "Connection dropped after submission",
        },
        status: "uncertain",
        legacy: true,
      },
      { receipt: null, status: "uncertain" },
      { receipt: undefined, status: "uncertain", legacy: true },
    ];
    for (const [index, { receipt, status, legacy }] of scenarios.entries()) {
      const id = index + 1;
      const sent: unknown[] = [];
      const dispatch = async (input: unknown) => {
        sent.push(input);
        if (receipt === undefined) {
          throw new Error("interrupted");
        }
        return receipt;
      };
      live = {
        externalTransport: {
          send: dispatch,
          ...(legacy === true ? {} : { sendMessage: dispatch }),
        },
      };
      assert.equal(await availability(), true);
      const first = await send(id);
      live = undefined;
      const replay = await send(id);
      assert.deepEqual(sent, [
        {
          to: "Editor",
          message: "Hi",
          operationId: id,
          conversationId: 1,
          ...(legacy === true ? {} : { exact: false }),
        },
      ]);
      const subject = { action: "send", status, targetLabel: "Editor" };
      for (const result of [first, replay]) {
        assert.deepEqual(result.subject(), subject);
        assert.equal(result.details["status"], status);
        assert.equal(result.isError, status === "sent" ? undefined : true);
      }
      assert.deepEqual(replay.output, first.output);
      assert.deepEqual(replay.details, first.details);
      if (status === "sent") {
        assert.deepEqual(first.output, receipt);
      } else {
        assert.partialDeepStrictEqual(
          first.output,
          receipt ?? { operationId: id, deliveryUnknown: true },
        );
        const guidance =
          status === "failed" ? /Check the refusal reason/ : /Do not retry automatically/;
        assert.match(text(first.output["guidance"]), guidance);
        assert.match(text(first.details["guidance"]), guidance);
        if (status === "uncertain") {
          assert.equal(first.output["status"], "uncertain");
        }
      }
    }
    assert.equal(await availability(), false);
    await assert.rejects(send(scenarios.length + 1), /transport is not available/);
  },
);

nodeTest(
  "send rejects control characters before journaling or reaching the recipient",
  async () => {
    let externalCalls = 0;
    const dispatch = async () => {
      externalCalls++;
      return { ok: true };
    };
    const h = memory({ externalTransport: { send: dispatch, sendMessage: dispatch } });
    const send = { action: "send", to: "main", message: "ok" };
    for (const external of [false, true]) {
      for (const [invalid, error] of [
        [{ to: "main\n" }, /control characters/],
        [{ message: "\x1b[31mred" }, /plain text/],
      ] as const) {
        await assert.rejects(h.call("intercom", { ...send, external, ...invalid }), error);
      }
    }
    for (const [attachment, error] of [
      [{ type: "snippet", name: "a\nb", content: "ok" }, /attachments\[0\]\.name/],
      [{ type: "file", name: "a.ts", content: "bad\x00byte" }, /attachments\[0\]\.content/],
      [
        { type: "snippet", name: "a.ts", content: "ok", language: "ts\x1b" },
        /attachments\[0\]\.language/,
      ],
    ] as const) {
      await assert.rejects(
        h.call("intercom", { ...send, external: true, attachments: [attachment] }),
        error,
      );
    }
    assert.equal(externalCalls, 0);
    assert.equal(h.memos.size, 0);
    assert.equal(h.admissions.length, 0);
  },
);
