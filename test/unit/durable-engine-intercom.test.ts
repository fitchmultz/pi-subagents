import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import type { Json, SubagentsHostAdapters } from "../../src/durable/index.ts";
import { hasVisibleText, pageText } from "../../src/durable/state.ts";
import { numberValue, record, records, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "Intercom scopes peers and tracks idle wake even if the earlier reporter has not run",
  async () => {
    for (const lag of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      await h.step(reporter);
      await assert.rejects(
        h.call("intercom", { action: "send", to: child, message: "no" }, 6, 2),
        /Unknown recipient/,
      );
      await h.call("intercom", { action: "claim", workingOn: "paper" }, 7, child);
      assert.equal(
        records((await h.call("intercom", { action: "list" }))["peers"]).at(-1)?.["workingOn"],
        "paper",
      );
      h.settle(numberValue(h.admissions[0]?.id), "x🪴y");
      if (!lag) {
        await h.step(reporter);
      }
      assert.equal(
        (await h.call("intercom", { action: "last", to: "one", offset: 1, limit: 2 }))["text"],
        "🪴",
      );
      const empty = await h.execution("intercom", { action: "last", to: child, offset: 4 });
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
      const args = { action: "send", to: "one", message: "again" };
      const wakeResult = await h.execution("intercom", args, 8);
      const wake = wakeResult.output;
      assert.equal(wake["conversationId"], child);
      assert.equal(wake["runId"], 8);
      assert.equal(wake["predecessor"], 1);
      assert.deepEqual(await h.call("intercom", args, 8), wake);
      if (lag) {
        await h.step(reporter);
      }
      const pending = { ...args, message: "queued before dispatch" };
      const queued = await h.call("intercom", pending, 12);
      assert.deepEqual(queued, { conversationId: child, runId: 8, status: "queued" });
      assert.deepEqual(await h.call("intercom", pending, 12), queued);
      await h.step(numberValue(wake["reporterId"]));
      const primary = h.admissions.at(-1);
      assert.ok(primary);
      assert.equal(primary.draft.content, "Intercom from 1: again");
      assert.equal(primary.draft.requestId, "fitchmultz.subagents:send:8");
      assert.equal(primary.draft.onAbort, "withdraw");
      assert.equal(primary.draft.whenBusy, "steer");
      assert.equal(h.submissions.get(primary.id)?.status, "placed");
      await h.step(numberValue(wake["reporterId"]));
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: queued before dispatch");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      const steer = await h.call("intercom", args, 9);
      assert.equal(steer["status"], "sent");
      assert.equal(h.admissions.at(-1)?.draft.whenBusy, "steer");
      assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:send:9");
      await h.call("delegate", { task: "hi", name: "one" }, 10);
      await assert.rejects(h.call("intercom", args, 11), /Ambiguous/);
      assert.equal(wakeResult.details["recipientName"], "one");
      const replayedWake = await h.execution("intercom", args, 8);
      assert.equal(replayedWake.details["recipientName"], "one");
      const byId = { ...args, to: child };
      assert.equal((await h.execution("intercom", byId, 13)).details["recipientName"], null);
      assert.equal((await h.execution("intercom", byId, 13)).details["recipientName"], null);
      const count = h.admissions.length;
      assert.deepEqual(await h.call("intercom", args, 9), steer);
      assert.deepEqual(await h.call("intercom", args, 8), wake);
      assert.deepEqual(await h.call("intercom", pending, 12), queued);
      assert.equal(h.admissions.length, count);
    }
  },
);

nodeTest("Intercom restores a settled child's model before waking it", async () => {
  const model = { provider: "alternate", modelId: "target" };
  let loaded = true;
  let loadingRefused = true;
  const attempts: number[] = [];
  const catalog = {
    getModel: () => (loaded ? { reasoning: true } : undefined),
  };
  const h = memory(
    {
      async prepareModels(id, _context, models) {
        if (id === undefined || id === 1) {
          return;
        }
        assert.equal(h.inCommit(), false);
        assert.equal(models, catalog);
        assert.deepEqual(h.config.get(id)?.model, model);
        attempts.push(id);
        if (loadingRefused) {
          throw new Error("Alternate provider cannot load");
        }
        await Promise.resolve();
        loaded = true;
      },
    },
    { models: catalog },
  );
  const first = await h.call("delegate", { task: "Review", model: "alternate/target" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  const send = { action: "send", to: child, message: "Take another look" };
  assert.equal(
    (await h.call("intercom", { ...send, message: "Guide the first run" }, 2))["status"],
    "queued",
  );
  assert.deepEqual(attempts, []);
  await h.step(reporter);
  await h.step(reporter);
  for (const admission of h.admissions.filter(({ conversationId }) => conversationId === child)) {
    h.settle(admission.id, "Done");
  }
  await h.step(reporter);

  loaded = false;
  await assert.rejects(h.call("intercom", send, 3), /Alternate provider cannot load/u);
  assert.equal((await h.runs("inspect", 1))["status"], "answered");
  loadingRefused = false;
  const wake = await h.call("intercom", send, 3);
  assert.equal(wake["predecessor"], 1);
  assert.equal(wake["conversationId"], child);
  assert.ok(loaded);
  assert.deepEqual(await h.call("intercom", send, 3), wake);
  assert.deepEqual(attempts, [child, child]);
  await h.step(numberValue(wake["reporterId"]));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: Take another look");
});

nodeTest(
  "external Intercom routes discovery, reads, presence, and replayable rich sends",
  async () => {
    const calls: unknown[] = [];
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("legacy send used"),
        list: async (input) => {
          calls.push(input);
          if (input.firstMatch === true) {
            return { peers: ["pi-peer-full-address@desk"], skippedDevices: ["slower"] };
          }
          return { peers: ["away"] };
        },
        last: async (input) => {
          calls.push(input);
          return { text: "ok" };
        },
        status: async (_context, input) => {
          assert.deepEqual(input, { scope: "project", conversationId: 64 });
          return { connected: true };
        },
        claim: async (input) => {
          calls.push(input);
          return { ok: true };
        },
        sendMessage: async (input) => {
          assert.ok(h.memos.has("6:external.intent"));
          calls.push(input);
          return { accepted: true, delivered: false, queued: true };
        },
      },
    });
    const call = (action: string, args: Json, id: number, conversationId?: number) =>
      h.call("intercom", { external: true, action, ...record(args) }, id, conversationId);
    assert.deepEqual(await call("list", { to: "away", scope: "project", children: true }, 1), {
      peers: ["away"],
    });
    assert.deepEqual(await call("list", { scope: "project", device: "all" }, 7, 64), {
      peers: ["away"],
    });
    assert.deepEqual(await call("list", { scope: "project", device: "desk" }, 8, 64), {
      peers: ["away"],
    });
    assert.deepEqual(
      await call("list", { to: "Peer", scope: "project", device: "all", firstMatch: true }, 10, 64),
      { peers: ["pi-peer-full-address@desk"], skippedDevices: ["slower"] },
    );
    assert.deepEqual(await call("list", { device: "desk", firstMatch: false }, 11, 64), {
      peers: ["away"],
    });
    const page = { to: "away", device: "desk", offset: 0, limit: 2, entryId: "entry" };
    assert.deepEqual(await call("last", page, 2, 64), { text: "ok" });
    assert.deepEqual(await call("last", { ...page, exact: false }, 9, 64), { text: "ok" });
    assert.deepEqual(await call("status", { scope: "project" }, 3, 64), { connected: true });
    const claim = (message: string, id: number) =>
      h.execution("intercom", { external: true, action: "claim", message }, id, 64);
    assert.equal((await claim("docs", 4)).details["status"], "updated");
    assert.equal(
      (await h.execution("intercom", { external: true, action: "claim", workingOn: "" }, 5))
        .details["status"],
      "cleared",
    );
    const send = {
      to: "away",
      device: "desk",
      exact: true,
      message: "see",
      attachments: [{ type: "snippet", name: "sample", content: "abc", language: "ts" }],
    };
    const receipt = await call("send", send, 6);
    assert.equal(receipt["queued"], true);
    assert.deepEqual(await call("send", send, 6), receipt);
    assert.deepEqual(calls, [
      { resolveTarget: "away", scope: "project", children: true, conversationId: 1 },
      { scope: "project", device: "all", conversationId: 64 },
      { scope: "project", device: "desk", conversationId: 64 },
      {
        resolveTarget: "Peer",
        scope: "project",
        device: "all",
        firstMatch: true,
        conversationId: 64,
      },
      { device: "desk", firstMatch: false, conversationId: 64 },
      { ...page, conversationId: 64 },
      { ...page, exact: false, conversationId: 64 },
      { workingOn: "docs", conversationId: 64 },
      { workingOn: "", conversationId: 1 },
      { ...send, operationId: 6, conversationId: 1 },
    ]);
  },
);
nodeTest(
  "bridge options cannot silently route locally and refused legacy sends replay as errors",
  async () => {
    const sent: unknown[] = [];
    const h = memory({
      externalTransport: {
        send: async (input) => {
          sent.push(input);
          return { ok: false };
        },
      },
    });
    const send = { action: "send", to: "main", message: "only remote" };
    for (const option of [
      { device: "away" },
      { scope: "project" },
      { children: false },
      { entryId: "entry" },
      { exact: false },
      { attachments: [] },
    ]) {
      await assert.rejects(h.call("intercom", { ...send, ...option }), /external: true/);
    }
    await assert.rejects(
      h.call("intercom", { action: "last", to: 1, entryId: 42, exact: true }),
      /external: true/,
    );
    await assert.rejects(
      h.call("intercom", { action: "list", external: true, exact: true }),
      /only valid for send and last/,
    );
    await assert.rejects(
      h.call("intercom", { action: "list", device: "all", firstMatch: true }),
      /external: true/,
    );
    for (const args of [
      { action: "list" },
      { action: "list", device: "desk" },
      { action: "status", device: "all" },
    ]) {
      await assert.rejects(
        h.call("intercom", { ...args, external: true, firstMatch: true }),
        /firstMatch.*list.*device.*all/,
      );
    }
    assert.deepEqual(
      (await h.call("intercom", { action: "list", firstMatch: false }))["peers"],
      (await h.call("intercom", { action: "list" }))["peers"],
    );
    assert.equal(h.admissions.length, 0);
    for (const children of [true, false]) {
      await assert.rejects(
        h.call("intercom", { external: true, action: "list", device: "all", children }),
        /Omit children with device/,
      );
    }
    for (let replay = 0; replay < 2; replay++) {
      const result = await h.execution("intercom", { ...send, external: true, exact: false }, 10);
      assert.equal(result.isError, true);
      assert.equal(result.details["status"], "failed");
    }
    assert.deepEqual(sent, [
      { to: "main", message: "only remote", conversationId: 1, operationId: 10 },
    ]);
  },
);
nodeTest(
  "external intent precedes the side effect; replay returns a receipt or uncertainty",
  async () => {
    let sends = 0;
    const h = memory({
      externalTransport: {
        send: async ({ operationId }) => {
          assert.ok(h.memos.has(`${operationId}:external.intent`));
          sends++;
          if (operationId === 2) {
            throw new Error("interrupted");
          }
          return { receipt: "ok" };
        },
      },
    });
    const args = { action: "send", external: true, to: "away", message: "hi" };
    for (const result of [
      await h.execution("intercom", args, 1),
      await h.execution("intercom", args, 1),
    ]) {
      assert.deepEqual(result.output, { receipt: "ok" });
      assert.deepEqual(result.subject(), { action: "send", status: "sent", targetLabel: "away" });
    }
    const uncertain = await h.execution("intercom", args, 2);
    assert.equal(uncertain.isError, true);
    assert.equal(uncertain.output["status"], "uncertain");
    assert.match(text(uncertain.output["guidance"]), /Do not retry automatically/);
    assert.equal(uncertain.details["status"], "uncertain");
    assert.equal(uncertain.details["targetLabel"], "away");
    assert.match(text(uncertain.details["guidance"]), /Do not retry automatically/);
    assert.equal(sends, 2);
  },
);

nodeTest("scalar failure receipts replay as errors after the adapter unloads", async () => {
  const args = { action: "send", external: true, to: "Editor", message: "Hi" };
  const failures = [
    [{ error: "offline" }, "failed"],
    [{ status: "failed" }, "failed"],
    [{ status: "uncertain" }, "uncertain"],
    [{ status: "uncertain", error: "connection lost" }, "uncertain"],
    [null, "uncertain"],
  ] as const;
  for (const [receipt, status] of failures) {
    let live: SubagentsHostAdapters | undefined = {
      externalTransport: {
        send: async () => assert.fail("Unexpected legacy send"),
        sendMessage: async () => receipt,
      },
    };
    const h = memory({ hostAdapters: () => live });
    const send = () => h.execution("intercom", args, 1);
    const first = await send();
    live = undefined;
    const replay = await send();
    for (const result of [first, replay]) {
      assert.deepEqual(result.subject(), { action: "send", status, targetLabel: "Editor" });
      assert.equal(result.isError, true);
    }
    assert.deepEqual(replay.output, first.output);
    assert.deepEqual(h.memos.get("1:external.receipt"), receipt);
  }
});

nodeTest(
  "live bridge receipts and uncertain intents survive unload without resending",
  async () => {
    let live: SubagentsHostAdapters | undefined;
    const h = memory({ hostAdapters: () => live });
    const status = async () =>
      (await h.call("intercom", { action: "status" }))["externalTransport"];
    const send = (id: number) =>
      h.execution("intercom", { action: "send", external: true, to: "Editor", message: "Hi" }, id);
    assert.equal(await status(), false);
    const sends: number[] = [];
    live = {
      externalTransport: {
        async send({ operationId }) {
          sends.push(operationId);
          if (operationId === 3) {
            throw new Error("interrupted");
          }
          if (operationId === 5) {
            return {
              accepted: false,
              delivered: false,
              id: "send-5",
              deliveryUnknown: true,
              reason: "Connection dropped after submission",
            };
          }
          return operationId === 1
            ? { accepted: false, delivered: false, reason: "offline" }
            : { accepted: true, delivered: false, queued: true };
        },
      },
    };
    assert.equal(await status(), true);
    const checkReceipts = async () => {
      const failed = await send(1);
      assert.equal(failed.isError, true);
      assert.equal(failed.output["reason"], "offline");
      assert.equal(failed.details["status"], "failed");
      assert.match(text(failed.details["guidance"]), /Check the refusal reason/);
      const queued = await send(2);
      assert.equal(queued.isError, undefined);
      assert.deepEqual(queued.details, { action: "send", targetLabel: "Editor", status: "queued" });
      const unconfirmed = await send(5);
      assert.equal(unconfirmed.isError, true);
      assert.equal(unconfirmed.details["status"], "uncertain");
      assert.equal(unconfirmed.output["deliveryUnknown"], true);
      assert.equal(unconfirmed.output["id"], "send-5");
      assert.match(text(unconfirmed.output["guidance"]), /Do not retry automatically/);
    };
    await checkReceipts();
    assert.equal((await send(3)).details["status"], "uncertain");
    live = undefined;
    assert.equal(await status(), false);
    await checkReceipts();
    const uncertain = await send(3);
    assert.equal(uncertain.isError, true);
    assert.equal(uncertain.details["status"], "uncertain");
    await assert.rejects(send(4), /transport is not available/);
    assert.deepEqual(sends, [1, 2, 5, 3]);
  },
);

nodeTest("intercom claim reads message and last pins visible assistant entries", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  assert.deepEqual(
    await h.call("intercom", { action: "claim", message: "  reviewing  docs " }, undefined, child),
    { workingOn: "reviewing docs" },
  );
  assert.equal(
    records((await h.call("intercom", { action: "list" }))["peers"]).at(-1)?.["workingOn"],
    "reviewing docs",
  );
  assert.deepEqual(
    await h.call(
      "intercom",
      { action: "claim", workingOn: "", message: "ignored" },
      undefined,
      child,
    ),
    { workingOn: "" },
  );
  const clearedPeer = records((await h.call("intercom", { action: "list" }))["peers"]).at(-1);
  assert.ok(clearedPeer);
  assert.equal("workingOn" in clearedPeer, false);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "x🪴y");
  await h.step(reporter);
  const answerId = numberValue(
    h.entries.find((entry) => entry.kind === "pi.assistant" && entry.conversationId === child)?.id,
  );
  const toolOnlyId = Math.max(...h.entries.map((entry) => entry.id)) + 1;
  h.entries.push({
    id: toolOnlyId,
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "toolCall" }] }],
  });
  assert.equal((await h.call("intercom", { action: "last", to: "one" }))["text"], "x🪴y");
  const pinned = await h.execution("intercom", {
    action: "last",
    to: child,
    entryId: answerId,
    limit: 1,
  });
  assert.equal(pinned.output["text"], "x");
  assert.equal(pinned.details["truncated"], true);
  assert.equal(pinned.details["nextOffset"], 1);
  assert.match(
    text(pinned.details["guidance"]),
    new RegExp(`last to=${child} entryId=${answerId} offset=1`),
  );
  const otherId = Math.max(...h.entries.map((entry) => entry.id)) + 1;
  h.entries.push({
    id: otherId,
    conversationId: 1,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "elsewhere" }] }],
  });
  await assert.rejects(
    h.execution("intercom", { action: "last", to: "one", entryId: otherId }),
    /not found/,
  );
});

nodeTest(
  "IMP-038: local and external intercom claim normalize workingOn and message consistently",
  async () => {
    const externalClaims: string[] = [];
    const h = memory({
      externalTransport: {
        send: async () => ({ ok: true }),
        claim: async ({ workingOn }) => {
          externalClaims.push(workingOn);
          return { ok: true, workingOn };
        },
      },
    });

    // Local claim normalizes workingOn and clears on whitespace-only workingOn
    const updated = await h.execution(
      "intercom",
      { action: "claim", workingOn: "  reviewing\n\tdocs  " },
      1,
    );
    assert.deepEqual(updated.output, { workingOn: "reviewing docs" });
    assert.equal(updated.details["status"], "updated");

    const clearedWhitespace = await h.execution(
      "intercom",
      { action: "claim", workingOn: "   \n\t ", message: "ignored" },
      2,
    );
    assert.deepEqual(clearedWhitespace.output, { workingOn: "" });
    assert.equal(clearedWhitespace.details["status"], "cleared");

    // External claim normalizes workingOn, clears on whitespace-only, and preserves workingOn: "" over message
    const extUpdated = await h.execution(
      "intercom",
      { action: "claim", external: true, workingOn: "  shipping\tfix\nnow " },
      3,
    );
    assert.equal(extUpdated.details["status"], "updated");
    const extClearedEmpty = await h.execution(
      "intercom",
      { action: "claim", external: true, workingOn: "", message: "ignored" },
      4,
    );
    assert.equal(extClearedEmpty.details["status"], "cleared");
    const extClearedWhitespace = await h.execution(
      "intercom",
      { action: "claim", external: true, workingOn: "  \n\t ", message: "ignored" },
      5,
    );
    assert.equal(extClearedWhitespace.details["status"], "cleared");
    const extMessage = await h.execution(
      "intercom",
      { action: "claim", external: true, message: "  from\tmessage  " },
      6,
    );
    assert.equal(extMessage.details["status"], "updated");
    assert.deepEqual(externalClaims, ["shipping fix now", "", "", "from message"]);
  },
);

nodeTest(
  "B7a-05: Intercom message queues behind a queued primary instead of restarting and aborting it",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const primary1 = h.admissions[0];
    assert.ok(primary1);
    h.settle(primary1.id, undefined, "model_error");

    const second = await h.runs("continue", 1, { prompt: "replacement" }, 10);
    const reporter2 = numberValue(second["reporterId"]);
    await h.hostAdmit(child, "host live");
    const watching = await h.step(reporter2);
    assert.equal(record(watching["checkpoint"])["phase"], "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");

    // Host run finishes so LiveDoc.run is now undefined, while queuedPrimary is still in InboxDoc
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.doc(h.live, child).run, undefined);

    const sent = await h.call("intercom", { action: "send", to: child, message: "follow-up" }, 11);
    assert.deepEqual(sent, { conversationId: child, runId: 10, status: "queued" });
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.ok(h.inbox(child).items.some((item) => item.id === queuedPrimary.id));
  },
);

nodeTest(
  "B7a-06: intercom last skips non-assistant/errored/invisible entries, clamps pageText, caps limit, and includes limit in guidance",
  async () => {
    // Pure helpers: hasVisibleText & pageText
    assert.equal(hasVisibleText("\x1b[32m\u200b\u200d\ufeff  \x1b[0m"), false);
    assert.equal(hasVisibleText("\x1b[32mhello\x1b[0m"), true);
    assert.throws(() => pageText("abc", { offset: -1 }), /non-negative/);
    assert.throws(() => pageText("abc", { limit: 16_385 }), /16384/);
    assert.deepEqual(pageText("abc", { offset: 99 }), {
      offset: 3,
      endOffset: 3,
      length: 3,
      text: "",
      truncated: false,
    });

    const h = memory();
    const run = await h.call("delegate", { task: "work", name: "peer" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const goodId = h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "visible reply" }],
        },
      ],
    });
    const lengthId = h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          stopReason: "length",
          content: [{ type: "text", text: "truncated reply" }],
        },
      ],
    });
    // Newer entries that must all be skipped by unpinned last:
    const toolUseId = h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "text", text: "running tool..." }],
        },
      ],
    });
    h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [{ role: "user", content: "not assistant" }],
    });
    const erroredId = h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [{ role: "assistant", isError: true, content: [{ type: "text", text: "err" }] }],
    });
    h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        { role: "assistant", stopReason: "error", content: [{ type: "text", text: "err2" }] },
      ],
    });
    h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "aborted" }] },
      ],
    });
    h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "\x1b[31m\u200b\u200d\ufeff\x1b[0m" }],
        },
      ],
    });

    const res = await h.execution("intercom", { action: "last", to: "peer", limit: 7 });
    assert.equal(res.output["entryId"], lengthId);
    assert.equal(res.output["text"], "truncat");
    assert.match(text(res.details["guidance"]), new RegExp(`offset=7 limit=7\\.`));

    // Pinned stop entry succeeds; pinned errored and toolUse entries are rejected
    assert.equal(
      (await h.execution("intercom", { action: "last", to: "peer", entryId: goodId })).output[
        "text"
      ],
      "visible reply",
    );
    await assert.rejects(
      h.execution("intercom", { action: "last", to: "peer", entryId: erroredId }),
      /no completed assistant message/,
    );
    await assert.rejects(
      h.execution("intercom", { action: "last", to: "peer", entryId: toolUseId }),
      /no completed assistant message/,
    );

    // Offset past length clamps instead of throwing
    const pastEnd = await h.execution("intercom", { action: "last", to: "peer", offset: 999 });
    assert.equal(pastEnd.output["offset"], "truncated reply".length);
    assert.equal(pastEnd.output["text"], "");
    assert.equal(pastEnd.output["truncated"], false);

    // Schema enforces maximum 16384 on intercom.limit
    const intercomTool = h.extension.tools.find((item) => item.name === "intercom");
    assert.ok(intercomTool);
    const check = compile(intercomTool.parameters);
    assert.equal(check.check({ action: "last", to: "peer", limit: 16_384 }), true);
    assert.equal(check.check({ action: "last", to: "peer", limit: 16_385 }), false);
  },
);

nodeTest(
  "B7a-07: local and external claims reject missing value or >256 UTF-16 code units before mutating",
  async () => {
    const extClaims: string[] = [];
    const h = memory({
      externalTransport: {
        send: async () => ({ ok: true }),
        claim: async ({ workingOn }) => {
          extClaims.push(workingOn);
          return { workingOn };
        },
      },
    });
    await h.call("intercom", { action: "claim", workingOn: "initial" }, 1);
    const tooLong = "x".repeat(257);
    const exactMax = `  ${"y".repeat(256)}  `;

    await assert.rejects(
      h.call("intercom", { action: "claim" }, 2),
      /requires workingOn or message/,
    );
    await assert.rejects(
      h.call("intercom", { action: "claim", workingOn: tooLong }, 3),
      /256 UTF-16/,
    );
    await assert.rejects(
      h.call("intercom", { action: "claim", external: true }, 4),
      /requires workingOn or message/,
    );
    await assert.rejects(
      h.call("intercom", { action: "claim", external: true, message: tooLong }, 5),
      /256 UTF-16/,
    );
    // Neither local group.claims nor external adapter mutated
    assert.equal(
      records((await h.call("intercom", { action: "list" }, 6))["peers"])[0]?.["workingOn"],
      "initial",
    );
    assert.deepEqual(extClaims, []);

    // Exact 256 normalized succeeds, and empty string clears
    assert.equal(
      (await h.call("intercom", { action: "claim", workingOn: exactMax }, 7))["workingOn"],
      "y".repeat(256),
    );
    assert.equal(
      (await h.call("intercom", { action: "claim", external: true, workingOn: "" }, 8))[
        "workingOn"
      ],
      "",
    );
    assert.deepEqual(extClaims, [""]);
  },
);

nodeTest(
  "B7a-14: external and local send reject control characters in recipient, message, and attachments before intent/admit",
  async () => {
    let externalCalls = 0;
    const h = memory({
      externalTransport: {
        send: async () => {
          externalCalls++;
          return { ok: true };
        },
        sendMessage: async () => {
          externalCalls++;
          return { ok: true };
        },
      },
    });
    await assert.rejects(
      h.call("intercom", { action: "send", external: true, to: "peer\n1", message: "ok" }, 1),
      /control characters/,
    );
    await assert.rejects(
      h.call("intercom", { action: "send", external: true, to: "peer", message: "\x1b[31mred" }, 2),
      /plain text/,
    );
    await assert.rejects(
      h.call(
        "intercom",
        {
          action: "send",
          external: true,
          to: "peer",
          message: "ok",
          attachments: [{ type: "snippet", name: "a\nb", content: "ok" }],
        },
        3,
      ),
      /attachments\[0\]\.name/,
    );
    await assert.rejects(
      h.call(
        "intercom",
        {
          action: "send",
          external: true,
          to: "peer",
          message: "ok",
          attachments: [{ type: "file", name: "a.ts", content: "bad\x00byte" }],
        },
        4,
      ),
      /attachments\[0\]\.content/,
    );
    await assert.rejects(
      h.call(
        "intercom",
        {
          action: "send",
          external: true,
          to: "peer",
          message: "ok",
          attachments: [{ type: "snippet", name: "a.ts", content: "ok", language: "ts\x1b" }],
        },
        5,
      ),
      /attachments\[0\]\.language/,
    );
    assert.equal(externalCalls, 0);
    assert.equal(h.memos.size, 0);

    // Local send mirrors recipient and message validation
    await assert.rejects(
      h.call("intercom", { action: "send", to: "main\n", message: "ok" }, 6),
      /control characters/,
    );
    await assert.rejects(
      h.call("intercom", { action: "send", to: "main", message: "hi\x1b[0m" }, 7),
      /plain text/,
    );
    assert.equal(h.admissions.length, 0);
  },
);

nodeTest(
  "B7a-15: external last maps error responses to isError/failed and maps pagination fields into details",
  async () => {
    let response: Json = { error: "Peer offline" };
    const h = memory({
      externalTransport: {
        send: async () => ({ ok: true }),
        last: async () => response,
      },
    });
    const failed = await h.execution("intercom", { action: "last", external: true, to: "away" }, 1);
    assert.equal(failed.isError, true);
    assert.equal(failed.details["status"], "failed");

    response = { text: "hello", offset: 0, totalLength: 20, nextOffset: 5 };
    const truncated = await h.execution(
      "intercom",
      { action: "last", external: true, to: "away" },
      2,
    );
    assert.equal(truncated.isError, undefined);
    assert.deepEqual(truncated.details, {
      action: "last",
      offset: 0,
      length: 20,
      nextOffset: 5,
      truncated: true,
    });

    response = { text: "world", offset: 5, totalLength: 10 };
    const complete = await h.execution(
      "intercom",
      { action: "last", external: true, to: "away" },
      3,
    );
    assert.deepEqual(complete.details, {
      action: "last",
      offset: 5,
      length: 10,
      truncated: false,
    });
  },
);
