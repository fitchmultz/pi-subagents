import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { SubagentsHostAdapters } from "../../src/durable/index.ts";
import { record, records, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "external batch send persists intent and replays each receipt with the adapter unloaded",
  async () => {
    const to = ["Exact@desk", "exact@desk", "Waiting@laptop", "Unknown@phone"];
    const args = {
      action: "send",
      external: true,
      to: [to[0], ...to],
      exact: true,
      message: "Check your build",
      attachments: [{ type: "snippet", name: "build", content: "go build" }],
    };
    const receipts = {
      results: [
        {
          to: "Exact@desk",
          id: "sent-1",
          recipient: "Pi-Exact@desk",
          accepted: true,
          delivered: true,
        },
        {
          to: "exact@desk",
          id: "failed-1",
          accepted: false,
          delivered: false,
          reason: "Unknown ID",
        },
        { to: "Waiting@laptop", id: "parked-1", accepted: true, delivered: false, queued: true },
        {
          to: "Unknown@phone",
          id: "uncertain-1",
          accepted: false,
          delivered: false,
          deliveryUnknown: true as const,
        },
      ],
    };
    const calls: unknown[] = [];
    let live: SubagentsHostAdapters | undefined = {
      externalTransport: {
        send: async () => assert.fail("Batch dispatched with the scalar adapter"),
        sendBatch: async (input) => {
          assert.deepEqual(h.memos.get("50:external.intent"), input);
          calls.push(input);
          return receipts;
        },
      },
    };
    const h = memory({ hostAdapters: () => live });
    const send = () => h.execution("intercom", args, 50, 64);
    const result = await send();
    const rows = records(result.output["results"]);
    const uncertain = rows[3];
    assert.ok(uncertain);
    assert.match(text(uncertain["guidance"]), /Do not retry automatically/);
    const { guidance: _guidance, ...rawUncertain } = uncertain;
    assert.deepEqual([...rows.slice(0, 3), rawUncertain], receipts.results);
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      records(result.details["results"]).map((row) => row["status"]),
      ["sent", "failed", "queued", "uncertain"],
    );
    assert.equal(records(result.details["results"])[1]?.["reason"], "Unknown ID");
    assert.deepEqual(result.subject(), { action: "send", status: "partial", count: 4 });
    assert.deepEqual(h.memos.get("50:external.receipt"), receipts);
    live = undefined;
    const replay = await send();
    assert.deepEqual(replay.output, result.output);
    assert.deepEqual(replay.details, result.details);
    assert.deepEqual(calls, [
      {
        to,
        message: args.message,
        exact: true,
        attachments: args.attachments,
        operationId: 50,
        conversationId: 64,
      },
    ]);
  },
);

nodeTest(
  "batch send retains identical acknowledgements and treats conflicting ones as uncertain",
  async () => {
    const sent = { to: "same@desk", accepted: true, id: "sent", delivered: true };
    const conflicting = { to: "conflict@desk", accepted: true, id: "earlier", delivered: true };
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("Batch dispatched with the scalar adapter"),
        sendBatch: async () => ({
          results: [
            sent,
            conflicting,
            { to: "same@desk", delivered: true, accepted: true, id: "sent" },
            { ...conflicting, accepted: false, delivered: false, reason: "offline" },
            { to: "not-queued@desk", accepted: true, delivered: false },
          ],
        }),
      },
    });
    const result = await h.execution("intercom", {
      action: "send",
      external: true,
      to: ["conflict@desk", "same@desk", "not-queued@desk"],
      message: "Check",
    });
    assert.notEqual(result.isError, true);
    const [conflict, same, pending] = records(result.output["results"]);
    assert.deepEqual(same, sent);
    for (const row of [conflict, pending]) {
      assert.equal(row?.["accepted"], false);
      assert.equal(row["deliveryUnknown"], true);
      assert.match(text(row["guidance"]), /Do not retry automatically/);
    }
  },
);

nodeTest("an unconfirmed batch is uncertain per target and never retried", async () => {
  const to = ["one@desk", "two@phone"];
  const calls: number[] = [];
  const h = memory({
    externalTransport: {
      send: async () => assert.fail("Batch dispatched with the scalar adapter"),
      sendBatch: async ({ operationId }) => {
        calls.push(operationId);
        throw new Error("Connection closed after dispatch");
      },
    },
  });
  const args = { action: "send", external: true, to, device: "desk", message: "Check" };
  const first = await h.execution("intercom", args, 12);
  const replay = await h.execution("intercom", args, 12);
  assert.equal(first.details["status"], "uncertain");
  assert.equal(first.isError, true);
  assert.deepEqual(replay.output, first.output);
  assert.deepEqual(
    records(first.output["results"]).map((row) => [row["to"], row["deliveryUnknown"]]),
    to.map((target) => [target, true]),
  );
  assert.deepEqual(calls, [12]);
});

nodeTest(
  "external last reads independent pages and legacy hosts do not receive array calls",
  async () => {
    const to = ["review@desk", "idle@phone"];
    const calls: unknown[] = [];
    const results = [
      {
        to: "review@desk",
        ok: true,
        entryId: "opaque/42",
        text: "🪴",
        offset: 1,
        nextOffset: 3,
        totalLength: 5,
      },
      { to: "idle@phone", ok: false, error: "No reply yet" },
    ];
    let live: SubagentsHostAdapters = {
      externalTransport: {
        send: async () => assert.fail("Legacy send must not receive a batch"),
        last: async () => assert.fail("Legacy last must not receive a batch"),
        lastBatch: async (input) => {
          calls.push(input);
          return { results };
        },
      },
    };
    const h = memory({ hostAdapters: () => live });
    const args = { action: "last", external: true, to: [...to, to[0]], offset: 1, limit: 2 };
    const result = await h.execution("intercom", args, 20, 64);
    assert.deepEqual(result.output, { results });
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      records(result.details["results"]).map((row) => row["status"]),
      ["read", "failed"],
    );
    const exact = { ...args, exact: true };
    await assert.rejects(h.call("intercom", { ...exact, entryId: "opaque/42" }), /one recipient/);
    await assert.rejects(
      h.call("intercom", { ...exact, to: to[0], entryId: 42 }),
      /string entryId/,
    );
    await assert.rejects(h.call("intercom", { ...exact, attachments: [] }), /only valid for send/);
    await assert.rejects(h.call("intercom", { ...args, external: false }), /external: true/);
    assert.deepEqual(await h.call("intercom", { ...args, exact: false }, 22, 64), { results });
    live = { externalTransport: { send: live.externalTransport?.send ?? assert.fail() } };
    await assert.rejects(h.call("intercom", args), /lastBatch/);
    await assert.rejects(
      h.call("intercom", { action: "send", external: true, to, message: "Check" }, 21),
      /sendBatch/,
    );
    assert.deepEqual(calls, [
      { to, offset: 1, limit: 2, operationId: 20, conversationId: 64 },
      { to, exact: false, offset: 1, limit: 2, operationId: 22, conversationId: 64 },
    ]);
    assert.equal(h.memos.has("21:external.intent"), false);
  },
);

nodeTest(
  "external last forwards firstReply only to capable transports, preserves skipped rows as non-errors, and validates illegal placements",
  async () => {
    const calls: unknown[] = [];
    const wireResults = [
      {
        to: "Slow@desk",
        ok: false,
        skipped: true,
        error: "Skipped after first reply.",
      },
      {
        to: "Fast@desk",
        ok: true,
        entryId: "entry-1",
        text: "Ready",
        offset: 0,
        totalLength: 5,
        latestTurnError: { entryId: "err-2", error: "later turn failed" },
      },
    ];
    let capable = true;
    const dynamicTransport: NonNullable<SubagentsHostAdapters["externalTransport"]> = {
      send: async () => assert.fail("History read must not call send"),
      lastBatch: async (input) => {
        calls.push(input);
        return { results: wireResults };
      },
    };
    Object.defineProperty(dynamicTransport, "lastBatchFirstReply", {
      enumerable: true,
      get: () => (capable ? true : undefined),
    });
    const h = memory({
      hostAdapters: () => ({ externalTransport: dynamicTransport }),
    });

    // Preserves first-input order, case-sensitive IDs, latestTurnError, and non-error skipped status.
    const early = await h.execution(
      "intercom",
      {
        action: "last",
        external: true,
        to: ["Fast@desk", "Slow@desk", "Fast@desk"],
        firstReply: true,
        exact: true,
      },
      30,
      64,
    );
    assert.notEqual(early.isError, true);
    assert.deepEqual(early.output, {
      results: [wireResults[1], wireResults[0]],
    });
    assert.deepEqual(
      records(early.details["results"]).map((row) => [row["to"], row["status"], row["skipped"]]),
      [
        ["Fast@desk", "read", undefined],
        ["Slow@desk", "skipped", true],
      ],
    );
    assert.deepEqual(records(early.details["results"])[0]?.["latestTurnError"], {
      entryId: "err-2",
      error: "later turn failed",
    });
    assert.deepEqual(early.subject(), { action: "last", status: "read", count: 2, skipped: 1 });

    // firstReply: false stays exhaustive and omits firstReply on transport input.
    await h.execution(
      "intercom",
      { action: "last", external: true, to: ["Fast@desk"], firstReply: false },
      31,
      64,
    );

    // Legacy transport without lastBatchFirstReply preserves exhaustive fallback without firstReply.
    capable = false;
    await h.execution(
      "intercom",
      { action: "last", external: true, to: ["Fast@desk", "Slow@desk"], firstReply: true },
      32,
      64,
    );

    assert.deepEqual(calls, [
      {
        to: ["Fast@desk", "Slow@desk"],
        exact: true,
        firstReply: true,
        operationId: 30,
        conversationId: 64,
      },
      { to: ["Fast@desk"], operationId: 31, conversationId: 64 },
      { to: ["Fast@desk", "Slow@desk"], operationId: 32, conversationId: 64 },
    ]);
    assert.equal(Object.hasOwn(record(calls[1]), "firstReply"), false);
    assert.equal(Object.hasOwn(record(calls[2]), "firstReply"), false);

    // Reject firstReply (both true and false) outside external action:"last" with a target array.
    for (const firstReply of [true, false]) {
      for (const invalid of [
        { action: "last", external: true, to: "Fast@desk", firstReply },
        { action: "last", to: "main", firstReply },
        { action: "last", external: false, to: ["Fast@desk"], firstReply },
        { action: "send", external: true, to: ["Fast@desk"], message: "hi", firstReply },
        { action: "list", external: true, device: "all", firstReply },
        { action: "status", external: true, firstReply },
        { action: "claim", external: true, message: "busy", firstReply },
      ]) {
        await assert.rejects(h.call("intercom", invalid), /firstReply/);
      }
    }
    // Reject entryId on any array target (even single-element arrays).
    await assert.rejects(
      h.call("intercom", {
        action: "last",
        external: true,
        to: ["Fast@desk"],
        entryId: "entry-1",
      }),
      /one recipient/,
    );
  },
);

nodeTest(
  "external last batch handles mixed read/failed/skipped rows and rejects contradictory or skipped-only responses",
  async () => {
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("Unexpected send"),
        lastBatchFirstReply: true,
        lastBatch: async ({ operationId }) => {
          if (operationId === 40) {
            return {
              results: [
                { to: "Missing@desk", ok: false, error: "Session not found" },
                {
                  to: "Fast@desk",
                  ok: true,
                  entryId: "e1",
                  text: "Answer",
                  offset: 0,
                  totalLength: 6,
                },
                { to: "Slow@desk", ok: false, skipped: true },
              ],
            };
          }
          if (operationId === 41) {
            return {
              results: [
                { to: "Contradict@desk", ok: true, skipped: true },
                { to: "Conflict@desk", ok: true, text: "A" },
                {
                  to: "Conflict@desk",
                  ok: false,
                  skipped: true,
                  error: "Skipped after first reply.",
                },
              ],
            };
          }
          return {
            results: [
              {
                to: "OnlySkipped@desk",
                ok: false,
                skipped: true,
                error: "Skipped after first reply.",
              },
            ],
          };
        },
      },
    });

    const mixed = await h.execution(
      "intercom",
      {
        action: "last",
        external: true,
        to: ["Missing@desk", "Fast@desk", "Slow@desk"],
        firstReply: true,
      },
      40,
    );
    assert.notEqual(mixed.isError, true);
    assert.equal(mixed.details["status"], "partial");
    assert.deepEqual(mixed.subject(), { action: "last", status: "partial", count: 3, skipped: 1 });
    assert.deepEqual(
      records(mixed.details["results"]).map((row) => [row["to"], row["status"]]),
      [
        ["Missing@desk", "failed"],
        ["Fast@desk", "read"],
        ["Slow@desk", "skipped"],
      ],
    );
    assert.deepEqual(records(mixed.output["results"])[2], {
      to: "Slow@desk",
      ok: false,
      skipped: true,
      error: "Skipped after first reply.",
    });

    const malformed = await h.execution(
      "intercom",
      {
        action: "last",
        external: true,
        to: ["Contradict@desk", "Conflict@desk"],
        firstReply: true,
      },
      41,
    );
    assert.equal(malformed.isError, true);
    assert.equal(malformed.details["status"], "failed");
    for (const row of records(malformed.output["results"])) {
      assert.equal(row["ok"], false);
      assert.equal(row["skipped"], undefined);
    }

    const skippedOnly = await h.execution(
      "intercom",
      { action: "last", external: true, to: ["OnlySkipped@desk"], firstReply: true },
      42,
    );
    assert.equal(skippedOnly.isError, true);
    assert.equal(skippedOnly.details["status"], "failed");
  },
);
