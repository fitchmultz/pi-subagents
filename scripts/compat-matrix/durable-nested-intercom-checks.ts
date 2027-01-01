import assert from "node:assert/strict";
import { join } from "node:path";
import type { ExternalTransport } from "../../src/durable/types.ts";
import { recordAt } from "../../src/shared/unknown.ts";
import {
  assertDeepSame,
  assertFunction,
  assertNumber,
  assertRecord,
  assertSame,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  createShortTempDir,
  getProp,
  removeTempDir,
  runCheck,
} from "./common.ts";
import {
  actorInputText,
  allConversationEntries,
  assertStoredActorInput,
  createRoutedResponder,
  type DurableHost,
  findToolResults,
  flattenStorageWrites,
  getFauxHelpers,
  hasChildAssistantAnswerWrite,
  latestUserText,
  lastNonSystemMessage,
  makeTextMessage,
  makeToolCallMessage,
  messageText,
  openDurableHarness,
  parseToolResultMessageJson,
  storedUserMessage,
  submitAndWait,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";

const kind = "fitchmultz.subagents.intercom.sent";
const message = "Review-7 Please check the build";
const external = {
  action: "send",
  external: true,
  exact: true,
  to: ["ready@desk", "away@phone", "lost@laptop", "parked"],
  device: "desk",
  message,
};
const receipts = {
  results: [
    {
      to: "ready@desk",
      accepted: true,
      delivered: true,
      recipient: "Pi-Ready@desk",
      device: "desk",
      transport: "unix-socket",
    },
    { to: "away@phone", accepted: false, delivered: false, reason: "Offline" },
    { to: "lost@laptop", accepted: false, delivered: false, deliveryUnknown: true as const },
    {
      to: "parked",
      accepted: true,
      delivered: false,
      queued: true,
      recipient: "Pi-Parked@desk",
      transport: "http-bridge",
    },
  ],
};
const requests = [
  {
    to: "ready@desk",
    recipient: "Pi-Ready@desk",
    device: "desk",
    transport: "unix-socket",
    exact: true,
  },
  {
    to: "parked",
    recipient: "Pi-Parked@desk",
    device: "desk",
    transport: "http-bridge",
    exact: true,
  },
];

function responses(host: DurableHost, localTarget?: () => string | number | undefined) {
  const helpers = getFauxHelpers(host);
  const localSend = () => ({ action: "send", to: localTarget?.(), message: "Local-1 Check" });
  const sends: Record<string, () => Record<string, unknown>> = {
    NESTED: () => external,
    LOCAL: localSend,
    REFUSED: () => ({ ...external, to: ["away@phone"], message: "Refused-1 Check" }),
    UNIX: () => ({ action: "send", external: true, to: "pi-fixtureaa", message: "Unix-2 Check" }),
    LEGACY: () => ({ action: "send", external: true, to: "legacy", message: "Legacy-2 Check" }),
    EMPTY: () => ({ action: "send", external: true, to: "empty", message: "Empty-2 Check" }),
    OFFLINE: () => ({ action: "send", external: true, to: "offline", message: "Offline-2 Check" }),
    UNCONFIRMED: () => ({
      action: "send",
      external: true,
      to: "unconfirmed",
      message: "Unconfirmed-2 Check",
    }),
  };
  return createRoutedResponder((ctx) => {
    const action = latestUserText(ctx);
    if (lastNonSystemMessage(ctx)?.["role"] === "toolResult") {
      return makeTextMessage(helpers, "Complete");
    }
    if (action.startsWith("DELEGATE")) {
      const name = action === "DELEGATE-ALIAS" ? String(localTarget?.()) : "listener";
      return makeToolCallMessage(helpers, [["delegate", { name, task: "Stand by" }]]);
    }
    if (action === "DIRECT") {
      return makeToolCallMessage(helpers, [["intercom", external]]);
    }
    if (action === "DIRECT-LOCAL") {
      return makeToolCallMessage(helpers, [
        ["intercom", { ...localSend(), message: "Direct-1 Check" }],
      ]);
    }
    const send = sends[action];
    if (send !== undefined) {
      return makeToolCallMessage(helpers, [
        [
          "codemode",
          { code: `await tools.intercom(${JSON.stringify(send())}); return "discarded";` },
          `code-${action}`,
        ],
      ]);
    }
    return makeTextMessage(helpers, "Ready");
  });
}

function onlyMarker(entries: readonly Record<string, unknown>[]) {
  const markers = entries.filter((entry) => entry["kind"] === kind);
  assert.equal(markers.length, 1, "one application-only nested send receipt");
  const marker = assertRecord(markers[0], "nested send receipt");
  assert.equal(marker["model"], undefined, "send receipt must not inject model messages");
  return marker;
}

async function checkReplay(host: DurableHost, sqliteFile: string, cutAtMarker: boolean) {
  const cut = Promise.withResolvers<undefined>();
  let close: Promise<void> | undefined;
  let sends = 0;
  let after: number | undefined;
  let early: number | undefined;
  let savedAfter: unknown;
  const first = await openDurableHarness(host, {
    sqliteFile,
    withCodingTools: true,
    responses: responses(host),
    extensionOptions: {
      externalTransport: {
        send: async () => assert.fail("Unexpected scalar send"),
        sendBatch: async ({ to }) => {
          sends++;
          assertDeepSame(to, external.to);
          const tip = (await allConversationEntries(host, first.root)).at(-1);
          assert.equal(tip?.["kind"], "pi.assistant");
          after = assertNumber(tip["id"], "pre-dispatch assistant entry");
          assert.equal(savedAfter, after, "intent must commit the boundary before dispatch");
          await callAsyncMethod(
            first.root,
            "submit",
            { type: "write", entry: { kind: "fixture.during-send", data: { arrived: true } } },
            host.backgroundContext,
          );
          early = assertNumber(
            (await allConversationEntries(host, first.root)).at(-1)?.["id"],
            "entry committed before acknowledgement",
          );
          assert.ok(early > after);
          return receipts;
        },
      } satisfies ExternalTransport,
    },
    onCommit(batches) {
      for (const write of flattenStorageWrites(batches)) {
        if (close !== undefined) {
          break;
        }
        const row = recordAt(write, "value");
        const memos = recordAt(row, "memos");
        const intent = recordAt(memos, "external.intent");
        if (intent !== undefined) {
          savedAfter = intent["after"];
        }
        const hit = cutAtMarker
          ? write["type"] === "entry" && row?.["kind"] === kind
          : memos?.["external.receipt"] !== undefined;
        if (hit) {
          close = first.close();
          cut.resolve(undefined);
        }
      }
    },
  });
  try {
    await Promise.race([
      cut.promise,
      submitAndWait(host, first.root, "NESTED").then(
        async () => {
          if (close !== undefined) {
            return close;
          }
          const entries = await allConversationEntries(host, first.root);
          throw new Error(
            `Nested send finished without reaching the cut: ${JSON.stringify(findToolResults(entries, "codemode"))}`,
          );
        },
        (error: unknown) => {
          if (close === undefined) {
            throw error;
          }
          return close;
        },
      ),
    ]);
    await close;
    assert.equal(sends, 1);
  } finally {
    await first.close();
  }

  let newSends = 0;
  const second = await openDurableHarness(host, {
    sqliteFile,
    withCodingTools: true,
    responses: responses(host),
    extensionOptions: {
      externalTransport: {
        async send({ to }) {
          newSends++;
          switch (to) {
            case "pi-fixtureaa":
              return {
                device: "fixture",
                transport: "unix-socket",
                accepted: true,
                delivered: true,
              };
            case "legacy":
              return { receipt: "ok" };
            case "empty":
              return { accepted: true, delivered: true, transport: "" };
            case "offline":
              return { error: "offline" };
            case "unconfirmed":
              return { status: "uncertain" };
            default:
              throw new Error(`Unexpected scalar recipient ${to}`);
          }
        },
        async sendBatch({ to }) {
          newSends++;
          return to.length === 1 ? { results: [receipts.results[1] ?? assert.fail()] } : receipts;
        },
      } satisfies ExternalTransport,
    },
  });
  try {
    const before = await allConversationEntries(host, second.root);
    assertSame(before.filter((entry) => entry["kind"] === kind).length, Number(cutAtMarker));
    assert.deepEqual(findToolResults(before, "codemode"), []);
    callMethod(second.harness, "resume");
    await waitForHarnessQuiet(host, second.harness, "nested send replay");
    const replayed = await allConversationEntries(host, second.root);
    const marker = onlyMarker(replayed);
    assert.deepEqual(marker["data"], { reference: "Review-7", after, requests });
    if (cutAtMarker) {
      assertDeepSame(marker, onlyMarker(before));
    }
    assert.equal(typeof marker["byTaskId"], "number");
    assert.ok(assertNumber(marker["id"], "marker entry ID") > assertNumber(early, "early entry"));
    assert.deepEqual(findToolResults(replayed, "intercom"), []);
    const outer = assertRecord(findToolResults(replayed, "codemode")[0], "outer tool result");
    assert.equal(outer["isError"], false, messageText(outer));
    assert.match(messageText(outer), /discarded/);
    assert.doesNotMatch(messageText(outer), /Review-7|Pi-Ready/);
    assertSame(newSends, 0);
    await submitAndWait(host, second.root, "DIRECT");
    await submitAndWait(host, second.root, "REFUSED");
    assertSame(newSends, 2);
    let entries = await allConversationEntries(host, second.root);
    assertDeepSame(onlyMarker(entries), marker);
    const scalarCases = [
      ["UNIX", "Unix-2", { to: "pi-fixtureaa", device: "fixture", transport: "unix-socket" }],
      ["LEGACY", "Legacy-2", { to: "legacy", transport: "external" }],
      ["EMPTY", "Empty-2", { to: "empty", transport: "external" }],
    ] as const;
    const scalarMarkers: unknown[] = [];
    const expectedMarkers: unknown[] = [];
    for (const [action, reference, request] of scalarCases) {
      const start = entries.length;
      await submitAndWait(host, second.root, action);
      entries = await allConversationEntries(host, second.root);
      const sent = onlyMarker(entries.slice(start));
      const anchor = entries.at(entries.indexOf(sent) - 1);
      assert.equal(anchor?.["kind"], "pi.assistant");
      scalarMarkers.push(sent["data"]);
      expectedMarkers.push({ reference, after: anchor["id"], requests: [request] });
    }
    assertDeepSame(scalarMarkers, expectedMarkers);
    for (const [action, guidance] of [
      ["OFFLINE", /Delivery failed/u],
      ["UNCONFIRMED", /Do not retry automatically/u],
    ] as const) {
      const start = entries.length;
      await submitAndWait(host, second.root, action);
      entries = await allConversationEntries(host, second.root);
      const next = entries.slice(start);
      assert.equal(
        next.some((entry) => entry["kind"] === kind),
        false,
      );
      const result = assertRecord(findToolResults(next, "codemode")[0], "scalar outer result");
      assert.equal(result["isError"], true);
      assert.match(messageText(result), guidance);
    }
    assertSame(newSends, 7);
  } finally {
    await second.close();
  }
}

async function checkLocal(host: DurableHost) {
  let to: string | number | undefined;
  const opened = await openDurableHarness(host, {
    withCodingTools: true,
    responses: responses(host, () => to),
  });
  try {
    const rootEntries = () => allConversationEntries(host, opened.root);
    const delegate = async (action: string) => {
      await submitAndWait(host, opened.root, action);
      await waitForHarnessQuiet(host, opened.harness, "delegated listener ready");
      const result = assertRecord(
        findToolResults(await rootEntries(), "delegate").at(-1),
        "delegate result",
      );
      return assertNumber(
        parseToolResultMessageJson(result, "delegate")["conversationId"],
        "listener conversation",
      );
    };
    const numbered = await delegate("DELEGATE");
    to = numbered;
    const child = await delegate("DELEGATE-ALIAS");
    assert.notEqual(child, numbered);
    await submitAndWait(host, opened.root, "DIRECT-LOCAL");
    const before = await rootEntries();
    assert.equal(
      before.some((entry) => entry["kind"] === kind),
      false,
    );
    const direct = assertRecord(findToolResults(before, "intercom").at(-1), "direct send");
    assert.equal(parseToolResultMessageJson(direct, "direct send")["conversationId"], numbered);
    assert.equal(recordAt(direct, "details")?.["recipientName"], "listener");

    let start = before.length;
    const checkNested = async (
      label: string | number,
      conversationId: number,
      recipientName: string | null,
    ) => {
      to = label;
      await submitAndWait(host, opened.root, "LOCAL");
      await waitForHarnessQuiet(host, opened.harness, "nested local send");
      const entries = await rootEntries();
      const marker = onlyMarker(entries.slice(start));
      const anchor = entries.at(entries.indexOf(marker) - 1);
      assert.equal(anchor?.["kind"], "pi.assistant");
      const target = await callAsyncMethod(
        opened.harness,
        "conversation",
        conversationId,
        host.backgroundContext,
      );
      assert.ok(
        (await allConversationEntries(host, target)).some((entry) =>
          JSON.stringify(entry["model"]).includes("Local-1 Check"),
        ),
      );
      assert.deepEqual(marker["data"], {
        reference: "Local-1",
        after: anchor["id"],
        requests: [{ to: String(label), conversationId, recipientName }],
      });
      start = entries.length;
    };
    await checkNested(String(numbered), child, String(numbered));
    await checkNested(numbered, numbered, "listener");
    await delegate("DELEGATE-DUPLICATE");
    start = (await rootEntries()).length;
    await checkNested(numbered, numbered, null);
  } finally {
    await opened.close();
  }
}

async function checkLocalHandoff(host: DurableHost, sqliteFile: string) {
  const ctx = host.backgroundContext;
  const helpers = getFauxHelpers(host);
  const question = "Followup-1 Child asks";
  const wakeText = "Followup-1 Main reply";
  const queuedText = "Followup-2 Queued reply";
  const wakeAnswer = "FIRST_REPLY_ANSWERED";
  let rootId = 0;
  let childId = 0;
  const send = (to: number, text: string) => ({ action: "send", to, message: text });
  const fromMain = (text: string) => `Intercom from ${rootId}: ${text}`;
  const replyResponses = createRoutedResponder((request) => {
    if (lastNonSystemMessage(request)?.["role"] === "toolResult") {
      return makeTextMessage(helpers, "Complete");
    }
    const user = latestUserText(request);
    if (user === "Launch") {
      return makeToolCallMessage(helpers, [["delegate", { name: "reviewer", task: "Ask main" }]]);
    }
    if (user === actorInputText(host, "Ask main", "parent", rootId)) {
      return makeToolCallMessage(helpers, [["intercom", send(rootId, question)]]);
    }
    if (user === "Reply") {
      return makeToolCallMessage(helpers, [["intercom", send(childId, wakeText)]]);
    }
    if (user === "Queue reply") {
      const args = JSON.stringify(send(childId, queuedText));
      return makeToolCallMessage(helpers, [
        ["codemode", { code: `await tools.intercom(${args})` }],
      ]);
    }
    const woke = user === actorInputText(host, fromMain(wakeText), "parent", rootId);
    return makeTextMessage(helpers, woke ? wakeAnswer : "Ready");
  });
  const common = { sqliteFile, responses: replyResponses, withCodingTools: true };
  const cut = Promise.withResolvers<undefined>();
  const dispatchGate = Promise.withResolvers<undefined>();
  let close: Promise<void> | undefined;
  const first = await openDurableHarness(host, {
    ...common,
    async beforeReporterPhase(task) {
      if (recordAt(task, "input")?.["prompt"] === fromMain(wakeText)) {
        await dispatchGate.promise;
      }
    },
    onCommit(batches) {
      const markerWritten = flattenStorageWrites(batches).some(
        (write) => recordAt(write, "value")?.["kind"] === kind,
      );
      if (markerWritten && close === undefined) {
        close = first.close();
        dispatchGate.resolve(undefined);
        cut.resolve(undefined);
      }
    },
  });
  try {
    rootId = assertNumber(getProp(first.root, "id"), "main conversation");
    await submitAndWait(host, first.root, "Launch");
    await waitForHarnessQuiet(host, first.harness, "child asked main and settled");
    const entries = await allConversationEntries(host, first.root);
    const delegate = assertRecord(findToolResults(entries, "delegate")[0], "delegate result");
    childId = assertNumber(
      parseToolResultMessageJson(delegate, "delegate")["conversationId"],
      "child",
    );
    const questionInput = `Intercom from ${childId}: ${question}`;
    const questions = entries
      .map(storedUserMessage)
      .filter((msg) => messageText(msg) === questionInput);
    assert.equal(questions.length, 1);
    assertStoredActorInput(host, questions[0], questionInput, "agent", "reviewer");
    await submitAndWait(host, first.root, "Reply");
    await Promise.race([
      cut.promise,
      submitAndWait(host, first.root, "Queue reply").then(
        () => assert.ok(close, "the nested receipt must commit before the outer result"),
        (error: unknown) => {
          if (close === undefined) {
            throw error;
          }
        },
      ),
    ]);
    await close;
  } finally {
    dispatchGate.resolve(undefined);
    await first.close();
  }

  const answered = Promise.withResolvers<undefined>();
  const second = await openDurableHarness(host, {
    ...common,
    async beforeReporterPhase(task) {
      const checkpoint = recordAt(recordAt(task, "state"), "checkpoint");
      // Let the native generation settle before the reporter tries to flush the queue.
      if (checkpoint?.["phase"] === "flush") {
        await answered.promise;
      }
    },
    onCommit(batches) {
      if (hasChildAssistantAnswerWrite(batches, wakeAnswer, rootId)) {
        answered.resolve(undefined);
      }
    },
  });
  try {
    callMethod(second.harness, "resume");
    await waitForHarnessQuiet(host, second.harness, "wake, queued handoff, and nested replay");
    const entries = await allConversationEntries(host, second.root);
    const direct = assertRecord(findToolResults(entries, "intercom").at(-1), "wake result");
    const wake = parseToolResultMessageJson(direct, "wake");
    assert.equal(wake["status"], "pending");
    assert.equal(recordAt(direct, "details")?.["recipientName"], "reviewer");
    const marker = onlyMarker(entries);
    const queuedTask = assertNumber(marker["byTaskId"], "original nested send task");
    assert.deepEqual(recordAt(marker, "data")?.["requests"], [
      { to: String(childId), conversationId: childId, recipientName: "reviewer" },
    ]);
    const codeResults = findToolResults(entries, "codemode");
    assert.equal(codeResults.length, 1);
    assert.equal(codeResults[0]?.["isError"], false);

    const defineDoc = assertFunction(host.durable["defineDoc"], "defineDoc");
    const groupDoc = defineDoc({
      kind: "fitchmultz.subagents.group",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "initial",
      initial: () => ({}),
    });
    const group = await callAsyncMethod(second.harness, "snapshot", groupDoc, rootId, ctx);
    const target = await callAsyncMethod(second.harness, "conversation", childId, ctx);
    const childEntries = await allConversationEntries(host, target);
    await callAsyncMethod(
      target,
      "commit",
      async (tx: unknown) => {
        for (const [taskId, text, state] of [
          [assertNumber(wake["runId"], "original main send task"), wakeText, "sent"],
          [queuedTask, queuedText, "queued"],
        ] as const) {
          const receipt = recordAt(recordAt(group, "receipts"), String(taskId));
          assert.equal(receipt?.["conversationId"], childId);
          assert.equal(receipt["status"], state);
          const requestId = `fitchmultz.subagents:send:${taskId}`;
          const admission = assertRecord(
            await callAsyncMethod(tx, "submissionByRequest", childId, requestId),
            `admission for ${text}`,
          );
          assert.equal(admission["type"], "input");
          assertSame(receipt["submissionId"], admission["id"]);
          const origin = await callAsyncMethod(tx, "task", taskId);
          assertSame(getProp(origin, "conversationId"), rootId);
          const matches = childEntries.filter(
            (entry) => messageText(storedUserMessage(entry)) === fromMain(text),
          );
          assert.equal(matches.length, 1, `${text} must be delivered once`);
          assertStoredActorInput(
            host,
            storedUserMessage(matches[0]),
            fromMain(text),
            "parent",
            rootId,
          );
          assertSame(matches[0]?.["id"], admission["entry"]);
          if (taskId === queuedTask) {
            assert.equal(
              recordAt(admission, "notify")?.["key"],
              "settled",
              "handed off as a primary",
            );
          }
        }
      },
      ctx,
    );
  } finally {
    answered.resolve(undefined);
    await second.close();
  }
}

export async function checkNestedIntercomReceipts(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: nested Intercom publishes pre-dispatch send receipts",
    async () => {
      const dir = createShortTempDir("ps-nic-");
      try {
        await checkReplay(host, join(dir, "receipt.sqlite"), false);
        await checkReplay(host, join(dir, "marker.sqlite"), true);
        await checkLocal(host);
        await checkLocalHandoff(host, join(dir, "local.sqlite"));
        return "External and local nested sends leave accepted-only receipts without changing model output";
      } finally {
        if (!keepTemp) {
          removeTempDir(dir);
        }
      }
    },
  );
}
