import assert from "node:assert/strict";
import { join } from "node:path";
import type { ExternalTransport } from "../../src/durable/types.ts";
import { recordAt } from "../../src/shared/unknown.ts";
import {
  assertDeepSame,
  assertNumber,
  assertRecord,
  assertSame,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  createShortTempDir,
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
  messageText,
  openDurableHarness,
  parseToolResultMessageJson,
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
    if (action === "DELEGATE" || action === "DELEGATE-ALIAS") {
      const name = action === "DELEGATE" ? "listener" : String(localTarget?.());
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

    let start = before.length;
    for (const [label, conversationId] of [
      [String(numbered), child],
      [numbered, numbered],
    ] as const) {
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
        requests: [{ to: String(label), conversationId }],
      });
      start = entries.length;
    }
  } finally {
    await opened.close();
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
        return "External and local nested sends leave accepted-only receipts without changing model output";
      } finally {
        if (!keepTemp) {
          removeTempDir(dir);
        }
      }
    },
  );
}
