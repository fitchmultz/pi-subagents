import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import type { DurableContext, ExternalTransport } from "../../src/durable/types.ts";
import { recordAt } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertRecord,
  callMethod,
  type CellCheckResult,
  createShortTempDir,
  getProp,
  removeTempDir,
  runCheck,
} from "./common.ts";
import {
  allConversationEntries,
  createRoutedResponder,
  type DurableHost,
  findToolResults,
  flattenStorageWrites,
  getFauxHelpers,
  latestUserText,
  lastNonSystemMessage,
  makeTextMessage,
  makeToolCallMessage,
  openDurableHarness,
  parseToolResultMessageJson,
  submitAndWait,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";

type SendBatch = NonNullable<ExternalTransport["sendBatch"]>;
const to = [
  "Peer@desk",
  "Away@phone",
  "Lost@laptop",
  "Parked@desk",
  "Blank@phone",
  "Offline@phone",
  "Conflict@desk",
  "Missing@desk",
];
const receipts = {
  results: [
    { to: "Peer@desk", id: "sent", recipient: "pi-EXACT@desk", accepted: true, delivered: true },
    { to: "Away@phone", id: "rejected", accepted: false, delivered: false, reason: "Not found" },
    {
      to: "Lost@laptop",
      id: "unknown",
      accepted: false,
      delivered: false,
      deliveryUnknown: true as const,
    },
    { to: "Parked@desk", id: "parked", accepted: true, delivered: false, queued: true },
    // Simulate an untyped adapter returning malformed or conflicting acknowledgements.
    { to: "Blank@phone" },
    { to: "Offline@phone", error: "offline" },
    { to: "Conflict@desk", accepted: false, delivered: false, reason: "offline" },
    { to: "Conflict@desk", accepted: true, delivered: true, id: "conflict" },
  ],
};
const pages = {
  results: [
    { to: "Peer@desk", ok: true, entryId: "opaque-123", text: "🪴", offset: 1, nextOffset: 3 },
    { to: "Away@phone", ok: false, error: "No reply" },
    { to: "Lost@laptop", text: "unconfirmed page" },
  ],
};

function externalResponses(host: DurableHost) {
  const helpers = getFauxHelpers(host);
  const inputs: Record<string, Record<string, unknown>> = {
    SEND: { action: "send", to: [...to, to[0]], exact: true, message: "Check your build" },
    LIST: { action: "list", scope: "project", device: "all" },
    LAST: { action: "last", to: to.slice(0, 3), offset: 1, limit: 2 },
  };
  return createRoutedResponder((ctx) => {
    const action = latestUserText(ctx);
    const args = inputs[action];
    return args === undefined || lastNonSystemMessage(ctx)?.["role"] === "toolResult"
      ? makeTextMessage(helpers, "Complete")
      : makeToolCallMessage(helpers, [["intercom", { ...args, external: true }, `test-${action}`]]);
  });
}

async function latestIntercom(host: DurableHost, root: unknown) {
  return assertRecord(
    findToolResults(await allConversationEntries(host, root), "intercom").at(-1),
    "Intercom tool result",
  );
}

async function checkReads(host: DurableHost, root: unknown) {
  await submitAndWait(host, root, "LIST");
  assert.deepEqual(parseToolResultMessageJson(await latestIntercom(host, root), "scoped list"), {
    ok: true,
    peers: ["Peer@desk"],
  });
  await submitAndWait(host, root, "LAST");
  const last = await latestIntercom(host, root);
  assert.equal(last["isError"], false);
  const result = parseToolResultMessageJson(last, "batch last");
  const rows = assertArray(result["results"], "batch last rows");
  assert.deepEqual(rows.slice(0, 2), pages.results.slice(0, 2));
  assert.equal(getProp(rows[2], "ok"), false);
}

function checkReplayedReceipts(result: Record<string, unknown>) {
  const rows = assertArray(result["results"], "batch receipts");
  assert.deepEqual(
    rows.map((row) => getProp(row, "to")),
    to,
  );
  for (const index of [0, 1, 3]) {
    assert.deepEqual(rows[index], receipts.results[index]);
  }
  assert.equal(getProp(rows[2], "id"), "unknown");
  for (const index of [4, 6, 7, 2]) {
    const row = rows[index];
    assert.equal(getProp(row, "accepted"), false);
    assert.equal(getProp(row, "deliveryUnknown"), true);
    assert.match(String(getProp(row, "guidance")), /Do not retry automatically/);
  }
  assert.equal(getProp(rows[5], "accepted"), false);
  assert.equal(getProp(rows[5], "deliveryUnknown"), undefined);
  assert.equal(getProp(rows[5], "error"), "offline");
}

async function checkReopen(host: DurableHost, sqliteFile: string, haveReceipt: boolean) {
  let additionalSends = 0;
  const unexpectedSend = async () => {
    additionalSends++;
    return assert.fail("Replay repeated a send");
  };
  const replayed = await openDurableHarness(host, {
    sqliteFile,
    responses: externalResponses(host),
    extensionOptions: {
      externalTransport: {
        send: unexpectedSend,
        sendBatch: unexpectedSend,
        list: async (input: unknown) => {
          assert.deepEqual(input, {
            device: "all",
            scope: "project",
            conversationId: getProp(replayed.root, "id"),
          });
          return { ok: true, peers: ["Peer@desk"] };
        },
        lastBatch: async (input: unknown) => {
          const { operationId, ...options } = assertRecord(input, "batch last input");
          assert.equal(typeof operationId, "number");
          assert.deepEqual(options, {
            to: to.slice(0, 3),
            offset: 1,
            limit: 2,
            conversationId: getProp(replayed.root, "id"),
          });
          return pages;
        },
      },
    },
  });
  try {
    assert.deepEqual(
      findToolResults(await allConversationEntries(host, replayed.root), "intercom"),
      [],
    );
    callMethod(replayed.harness, "resume");
    await waitForHarnessQuiet(host, replayed.harness, "replayed Intercom send");
    const send = await latestIntercom(host, replayed.root);
    const result = parseToolResultMessageJson(send, "replayed Intercom send");
    if (haveReceipt) {
      assert.equal(send["isError"], false);
      checkReplayedReceipts(result);
      await checkReads(host, replayed.root);
    } else {
      assert.equal(send["isError"], true);
      assert.deepEqual(
        assertArray(result["results"], "uncertain recipients").map((row) => [
          getProp(row, "to"),
          getProp(row, "deliveryUnknown"),
        ]),
        to.map((target) => [target, true]),
      );
    }
    assert.equal(additionalSends, 0, "Replay must not dispatch known or unconfirmed targets");
  } finally {
    await replayed.close();
  }
}

async function checkReplayWindow(host: DurableHost, sqliteFile: string, haveReceipt: boolean) {
  const cut = Promise.withResolvers<undefined>();
  let close: Promise<void> | undefined;
  let intent: unknown;
  let receiverEffects = 0;
  const first = await openDurableHarness(host, {
    sqliteFile,
    responses: externalResponses(host),
    extensionOptions: {
      externalTransport: {
        send: async () => assert.fail("Batch fell back to scalar send"),
        sendBatch: async (input: Parameters<SendBatch>[0], { abortSignal }: DurableContext) => {
          receiverEffects++;
          assert.deepEqual(input, {
            operationId: getProp(intent, "operationId"),
            conversationId: getProp(first.root, "id"),
            to,
            exact: true,
            message: "Check your build",
          });
          assert.deepEqual(intent, input, "intent must be durable before the transport runs");
          if (!haveReceipt) {
            assert.ok(abortSignal);
            stopBeforeToolResult();
            await once(abortSignal, "abort");
            abortSignal.throwIfAborted();
          }
          return receipts;
        },
      },
    },
    onCommit(batches) {
      for (const write of flattenStorageWrites(batches)) {
        const memos = recordAt(write["value"], "memos");
        if (memos?.["external.intent"] !== undefined) {
          intent = memos["external.intent"];
        }
        if (haveReceipt && memos?.["external.receipt"] !== undefined && close === undefined) {
          assert.deepEqual(memos["external.receipt"], receipts);
          stopBeforeToolResult();
        }
      }
    },
  });
  function stopBeforeToolResult() {
    close = first.close();
    cut.resolve(undefined);
  }
  try {
    const submitted = submitAndWait(host, first.root, "SEND");
    // If validation or dispatch fails, the model finishes instead of reaching the cut.
    await Promise.race([
      cut.promise,
      submitted.then(
        () => assert.ok(close !== undefined, "Tool finished before expected cut"),
        (error: unknown) => {
          if (close === undefined) {
            throw error;
          }
        },
      ),
    ]);
    await close;
    assert.equal(receiverEffects, 1);
  } finally {
    await first.close();
  }
  await checkReopen(host, sqliteFile, haveReceipt);
}

export async function checkExternalBatchIntercom(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: device-scoped list, batch pages, and send journal replay",
    async () => {
      const dir = createShortTempDir("ps-batch-");
      try {
        await checkReplayWindow(host, join(dir, "receipt.sqlite"), true);
        await checkReplayWindow(host, join(dir, "intent.sqlite"), false);
        return "Mixed receipts preserved; unconfirmed targets not resent; list and pages routed";
      } finally {
        if (!keepTemp) {
          removeTempDir(dir);
        }
      }
    },
  );
}
