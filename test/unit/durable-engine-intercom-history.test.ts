import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { Entry } from "../../src/durable/index.ts";
import { numberValue, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest("local history pages a settled reply in UTF-16 and clamps offsets beyond it", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "x🪴y");
  const page = await h.call("intercom", { action: "last", to: "one", offset: 1, limit: 2 });
  assert.equal(page["text"], "🪴");
  assert.equal(page["nextOffset"], 3);
  await h.step(reporter);
  const empty = await h.execution("intercom", { action: "last", to: child, offset: 999 });
  assert.equal(empty.output["text"], "");
  assert.deepEqual(empty.details, {
    action: "last",
    targetLabel: "one",
    status: "read",
    offset: 4,
    endOffset: 4,
    length: 4,
    truncated: false,
  });
  const args = { action: "last", to: child };
  assert.equal((await h.call("intercom", { ...args, limit: 16_384 }))["text"], "x🪴y");
  for (const invalid of [{ offset: -1 }, { limit: 16_385 }]) {
    await assert.rejects(h.call("intercom", { ...args, ...invalid }), /Invalid intercom input/);
  }
});

nodeTest(
  "local history skips unfinished and invisible replies and pins only the requested peer's entries",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "work", name: "peer" }, 1);
    const child = numberValue(run["conversationId"]);
    await h.step(numberValue(run["reporterId"]));
    const entry = (message: NonNullable<Entry["model"]>[number], conversationId = child) =>
      h.addEntry({ conversationId, kind: "pi.assistant", model: [message] });
    const reply = (value: string, flags: { stopReason?: string; isError?: boolean } = {}) => ({
      role: "assistant",
      content: [{ type: "text", text: value }],
      ...flags,
    });
    const visible = entry(reply("visible reply", { stopReason: "stop" }));
    const length = entry(reply("truncated reply", { stopReason: "length" }));
    for (const message of [
      { role: "user", content: "not assistant" },
      reply("errored reply", { stopReason: "error" }),
      reply("aborted reply", { stopReason: "aborted" }),
      { role: "assistant", content: [{ type: "toolCall" }] },
      reply("\x1b[31m\u200b\u200d\ufeff\x1b[0m"),
    ]) {
      entry(message);
    }
    const last = { action: "last", to: "peer" };
    for (const message of [
      reply("failed reply", { isError: true }),
      reply("running tool...", { stopReason: "toolUse" }),
    ]) {
      await assert.rejects(
        h.call("intercom", { ...last, entryId: entry(message) }),
        /no completed assistant message/,
      );
    }
    const latest = await h.call("intercom", last);
    assert.equal(latest["entryId"], length);
    assert.equal(latest["text"], "truncated reply");
    const pinned = await h.execution("intercom", { ...last, entryId: visible, limit: 7 });
    assert.equal(pinned.output["text"], "visible");
    assert.equal(pinned.details["truncated"], true);
    assert.equal(pinned.details["nextOffset"], 7);
    assert.ok(
      text(pinned.details["guidance"]).includes(
        `last to=${child} entryId=${visible} offset=7 limit=7.`,
      ),
    );

    const elsewhere = entry(reply("elsewhere"), 1);
    await assert.rejects(h.call("intercom", { ...last, entryId: elsewhere }), /not found/);
  },
);

nodeTest(
  "external history forwards exact pinned pages and maps the bridge's pagination and errors",
  async () => {
    const target = { to: "away", device: "desk", entryId: "entry" };
    for (const [page, result, details, isError] of [
      [
        { ...target, offset: 0, limit: 5 },
        { text: "hello", offset: 0, totalLength: 10, nextOffset: 5 },
        { offset: 0, length: 10, nextOffset: 5, truncated: true },
        undefined,
      ],
      [
        { ...target, to: "pi-peer-full-address@desk", exact: true, offset: 5, limit: 5 },
        { text: "world", offset: 5, totalLength: 10 },
        { offset: 5, length: 10, truncated: false },
        undefined,
      ],
      [
        { ...target, exact: false, offset: 0, limit: 5 },
        { error: "Peer offline" },
        { status: "failed" },
        true,
      ],
    ] as const) {
      const calls: unknown[] = [];
      const h = memory({
        externalTransport: {
          send: async () => assert.fail("Unexpected send"),
          last: async (input) => {
            calls.push(input);
            return result;
          },
        },
      });
      const fetched = await h.execution(
        "intercom",
        { action: "last", external: true, ...page },
        undefined,
        64,
      );
      assert.deepEqual(fetched.output, result);
      assert.deepEqual(fetched.details, { action: "last", ...details });
      assert.equal(fetched.isError, isError);
      assert.deepEqual(calls, [{ ...page, conversationId: 64 }]);
    }
  },
);
