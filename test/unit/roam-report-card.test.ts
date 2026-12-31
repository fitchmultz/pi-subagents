import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { InputNotice } from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { memory } from "../support/durable-engine-memory.ts";
import { collectElements, createRoamCardHarness } from "../support/roam-card-harness.ts";

nodeTest("Roam report cards carry child usage and live status into transcript cards", async (t) => {
  const harness = await createRoamCardHarness(t);
  const {
    capturedOptions,
    cardMod,
    cardWordsMod,
    openedConversations,
    renderStateful,
    resetState,
  } = harness;
  assert.ok(capturedOptions.inputDraft !== undefined);
  const inputDraft = capturedOptions.inputDraft;
  const reportWithUsage: InputNotice = {
    kind: "report",
    conversation: "conv-123",
    label: "Researcher",
    outcome: "answered",
    text: "Subagent Researcher (runId 1) answered [$1.25, 150.0K tokens]: Done",
    body: "**Done**",
    usage: "$1.25, 150.0K tokens",
    model: "vendor/child",
    cwd: "/work",
    changedFiles: ["parser.ts"],
  };
  const draftWithUsage = inputDraft(reportWithUsage);
  assert.ok(draftWithUsage.entry !== undefined);
  assert.equal(draftWithUsage.entry.kind, "fitchmultz.subagents.report");
  assert.deepEqual(draftWithUsage.entry.data, {
    label: "Researcher",
    body: "**Done**",
    outcome: "answered",
    usage: "$1.25, 150.0K tokens",
    model: "vendor/child",
    cwd: "/work",
    changedFiles: ["parser.ts"],
  });

  const ReportEntryView = cardMod["ReportEntryView"];
  if (typeof ReportEntryView !== "function") {
    throw new Error("Expected ReportEntryView function export");
  }
  const renderReport = (props: Record<string, unknown>) =>
    renderStateful(() => Reflect.apply(ReportEntryView, undefined, [props]));
  await t.test(
    "report cards render compact single-line rows that expand inline and resolve Run details model",
    () => {
      resetState();
      harness.registryParts = () => [{ slot: "side", part: "subagent-pane" }];
      harness.modelRows = () => [
        {
          provider: "vendor",
          models: [{ model: "child", name: "Display Child Model" }],
        },
      ];
      try {
        const reportProps = {
          entry: { data: draftWithUsage.entry?.data },
          committed: {
            data: { author: { kind: "subagent", conversation: "conv-123", name: "Researcher" } },
          },
        };
        // Collapsed by default: single-line row with badge, name, resolved model, usage, chevron, and OpenChild.
        const collapsed = renderReport(reportProps);
        const usage = collapsed.find((el) => el.props["title"] === "$1.25, 150.0K tokens");
        assert.equal(usage?.props["children"], "$1.25 · 150.0K");
        assert.ok(collapsed.some((el) => el.props["children"] === "Researcher"));
        assert.ok(collapsed.some((el) => el.props["children"] === "done"));
        assert.ok(
          collapsed.some(
            (el) =>
              el.props["title"] === "vendor/child" &&
              el.props["children"] === "Display Child Model",
          ),
        );
        const toggle = collapsed.find(
          (el) => el.type === "button" && el.props["className"] === "reportToggle",
        );
        assert.equal(toggle?.props["aria-expanded"], false);
        assert.equal(
          collapsed.some((el) => el.type === "Markdown" || el.type === "details"),
          false,
          "collapsed report card omits full markdown report and run details",
        );

        // Clicking OpenChild opens the child pane directly without toggling expansion.
        const openButton = collapsed.find(
          (el) => el.type === "IconButton" && el.props["data-subagent-card-open"] === "Researcher",
        );
        assert.ok(openButton !== undefined && typeof openButton.props["onClick"] === "function");
        Reflect.apply(openButton.props["onClick"], undefined, []);
        assert.deepEqual(openedConversations, ["conv-123"]);
        assert.equal(
          renderReport(reportProps).find((el) => el.props["className"] === "reportToggle")?.props[
            "aria-expanded"
          ],
          false,
        );

        // Clicking the compact row expands inline to show full markdown and Run details with resolved model name.
        assert.ok(typeof toggle.props["onClick"] === "function");
        Reflect.apply(toggle.props["onClick"], undefined, []);
        const expanded = renderReport(reportProps);
        const expandedToggle = expanded.find((el) => el.props["className"] === "reportToggle");
        assert.equal(expandedToggle?.props["aria-expanded"], true);
        assert.equal(
          expanded.some((el) => el.type === "Message.Text"),
          false,
          "expanded report renders full markdown without double-disclosure clamp",
        );
        assert.ok(
          expanded.some(
            (el) => el.type === "Markdown" && el.props["text"] === reportWithUsage.body,
          ),
        );
        assert.ok(expanded.some((el) => el.type === "details"));
        const summary = expanded.find((el) => el.type === "summary");
        assert.ok(
          isUnknownArray(summary?.props["children"]) &&
            summary.props["children"].includes("runDetails"),
        );
        // Run details resolves model via ModelName (human name, never raw provider UUID in <code>).
        assert.deepEqual(
          expanded.filter((el) => el.type === "code").map((el) => el.props["children"]),
          ["/work", "parser.ts"],
        );
        const resolvedModels = expanded.filter(
          (el) =>
            el.props["title"] === "vendor/child" && el.props["children"] === "Display Child Model",
        );
        assert.equal(
          resolvedModels.length,
          2,
          "header and Run details both resolve model name via ModelName",
        );

        // Clicking again collapses back to a single line.
        assert.ok(typeof expandedToggle.props["onClick"] === "function");
        Reflect.apply(expandedToggle.props["onClick"], undefined, []);
        assert.equal(
          renderReport(reportProps).some((el) => el.type === "Markdown"),
          false,
        );
      } finally {
        harness.modelRows = () => [];
        harness.registryParts = () => [];
        openedConversations.length = 0;
      }
    },
  );

  await t.test("report cards reuse the shared provider model index", () => {
    let indexed = 0;
    const models = [
      {
        model: "child",
        get name() {
          indexed++;
          return "Display name";
        },
      },
    ];
    harness.modelRows = () => [{ provider: "vendor", models }];
    try {
      for (let index = 0; index < 2; index++) {
        resetState();
        const card = renderReport({ entry: { data: draftWithUsage.entry?.data } });
        assert.ok(
          card.some(
            (element) =>
              element.props["title"] === "vendor/child" &&
              element.props["children"] === "Display name",
          ),
        );
      }
      assert.equal(indexed, 1);
    } finally {
      harness.modelRows = () => [];
    }
  });

  const reportWithoutUsage: InputNotice = {
    kind: "report",
    conversation: "conv-123",
    label: "Researcher",
    outcome: "answered",
    text: "Subagent Researcher (runId 2) answered: Plain",
    body: "Plain",
  };
  const draftWithoutUsage = inputDraft(reportWithoutUsage);
  assert.ok(draftWithoutUsage.entry !== undefined);
  assert.deepEqual(draftWithoutUsage.entry.data, {
    label: "Researcher",
    body: "Plain",
    outcome: "answered",
  });
  resetState();
  const renderedWithout = renderReport({ entry: { data: draftWithoutUsage.entry.data } });
  assert.ok(
    !renderedWithout.some((el) => el.props["className"] === "usage" || el.type === "details"),
  );

  // Stopped report with empty body and no lineage renders a non-expandable single-line summary.
  resetState();
  const emptyStopped = renderReport({
    entry: { data: { label: "Idle", body: "", outcome: "stopped" } },
  });
  assert.equal(
    emptyStopped.some((el) => el.props["className"] === "reportToggle"),
    false,
  );
  assert.ok(emptyStopped.some((el) => el.props["className"] === "reportSummary"));

  // Failed report defaults to expanded so errors are immediately visible and collapses on click.
  const failure = "Provider rejected this request: account not signed in.";
  const failedProps = {
    entry: {
      data: {
        outcome: "failed",
        body: "",
        failure: { reason: "provider_error", detail: failure },
      },
    },
    committed: {
      data: { author: { kind: "subagent", conversation: "123", name: "Legacy name" } },
    },
  };
  resetState();
  const failedExpanded = renderReport(failedProps);
  assert.ok(failedExpanded.some((el) => el.props["children"] === "Legacy name"));
  assert.ok(failedExpanded.some((el) => el.props["children"] === "failedBadge"));
  assert.ok(
    failedExpanded.some((el) => el.props["children"] === failure),
    "failed report defaults to expanded so error detail is visible immediately",
  );
  const failedToggle = failedExpanded.find((el) => el.props["className"] === "reportToggle");
  assert.ok(failedToggle !== undefined && typeof failedToggle.props["onClick"] === "function");
  assert.equal(failedToggle.props["aria-expanded"], true);
  Reflect.apply(failedToggle.props["onClick"], undefined, []);
  const failedCollapsed = renderReport(failedProps);
  assert.equal(
    failedCollapsed.some((el) => el.props["children"] === failure),
    false,
  );

  await t.test("delegation renders the same row throughout its lifecycle", () => {
    const delegateCard = cardMod["delegateCard"];
    assert.ok(isRecord(delegateCard) && typeof delegateCard["item"] === "function");
    assert.equal(delegateCard["itemAllStatuses"], true);
    for (const [status, badge] of [
      ["pending", "pending"],
      ["running", "running"],
      ["error", "failedBadge"],
      ["done", "delegated"],
      ["cancelled", "cancelled"],
    ] as const) {
      const card = collectElements(
        Reflect.apply(delegateCard["item"], undefined, [
          {
            call: {
              name: "fitchmultz__subagents__tools__delegate",
              status,
              args: { kind: "object", value: { name: "Researcher" } },
              ...(status === "error" ? { error: failure } : {}),
            },
          },
        ]),
      );
      assert.ok(
        card.some(
          (el) =>
            el.props["data-subagent-card"] === "Researcher" &&
            el.props["data-delegation-status"] === status,
        ),
      );
      assert.ok(card.some((el) => el.props["children"] === badge));
      if (status === "error") {
        assert.ok(card.some((el) => el.props["children"] === failure));
      }
    }
  });

  await t.test("Intercom card claims use message only when workingOn is absent", () => {
    const card = cardMod["intercomCard"];
    assert.ok(isRecord(card) && typeof card["running"] === "function");
    for (const [value, key] of [
      [{ message: "Reviewing parser" }, "update"],
      [{ workingOn: "", message: "Reviewing parser" }, "clear"],
      [{ workingOn: " \t " }, "clear"],
    ] as const) {
      assert.deepEqual(
        Reflect.apply(card["running"], undefined, [
          {
            name: "fitchmultz__subagents__tools__intercom",
            status: "running",
            args: { kind: "object", value: { action: "claim", ...value } },
          },
        ]),
        { kind: "agent", verb: { namespace: "fitchmultz.subagents", key, params: [true] } },
      );
    }
  });

  await t.test("nested Intercom sends distinguish a stopped call from failed delivery", () => {
    const card = cardMod["intercomCard"];
    assert.ok(
      isRecord(card) &&
        typeof card["describe"] === "function" &&
        typeof card["description"] === "function",
    );
    const send = {
      name: "fitchmultz__subagents__tools__intercom",
      args: { kind: "object", value: { action: "send", to: "Editor", message: "Review" } },
      toolCall: "send-1",
      depth: 1,
    };
    for (const [status, key] of [
      ["failed", "failedMessage"],
      ["uncertain", "uncertainMessage"],
    ] as const) {
      const call = { ...send, status: "done", error: JSON.stringify({ status }) };
      assert.deepEqual(Reflect.apply(card["describe"], undefined, [call]), {
        kind: "agent",
        verb: { namespace: "fitchmultz.subagents", key, params: ["Editor"] },
        object: "Editor",
      });
    }
    const cancelled = { ...send, status: "cancelled", error: '{"status":"uncertain"}' };
    assert.deepEqual(Reflect.apply(card["description"], undefined, [cancelled]), {
      namespace: "fitchmultz.subagents",
      key: "stopped",
      params: [],
    });
  });

  await t.test("card details retain bracketed errors without showing incomplete answers", () => {
    const card = cardMod["runsCard"];
    assert.ok(isRecord(card) && typeof card["detail"] === "function");
    const inspect = {
      name: "fitchmultz__subagents__tools__agent_runs",
      args: { kind: "object", value: { action: "inspect", runId: 1 } },
      diagnostics: [],
      toolCall: "inspect-1",
    };
    const cutReceipt = '{"accepted":false,"reason":"off';
    for (const [fields, line] of [
      [
        {
          status: "error",
          error: cutReceipt,
          diagnostics: [{ severity: "error", message: "Provider is offline" }],
        },
        "Provider is offline",
      ],
      [{ status: "error", error: cutReceipt }, "callFailed"],
      [
        {
          status: "error",
          error: "[provider_error] denied",
          output: '{"text":"Access expired"}',
        },
        "Access expired",
      ],
      [{ status: "error", error: " [provider_error] denied \n" }, "[provider_error] denied"],
      [
        {
          status: "cancelled",
          diagnostics: [{ severity: "error", message: " {worker} stopped \n" }],
        },
        "{worker} stopped",
      ],
    ] as const) {
      const detail: unknown = Reflect.apply(card["detail"], undefined, [
        { call: { ...inspect, ...fields } },
      ]);
      assert.ok(
        collectElements(detail).some((el) => el.props["children"] === line),
        line,
      );
    }
    assert.equal(
      Reflect.apply(card["detail"], undefined, [
        { call: { ...inspect, status: "done", output: '{"text":"unfinished answer' } },
      ]),
      null,
    );
  });

  const batchCards = () => {
    const card = cardMod["intercomCard"];
    assert.ok(
      isRecord(card) &&
        typeof card["callDetail"] === "function" &&
        typeof card["describe"] === "function" &&
        typeof card["description"] === "function" &&
        typeof card["failure"] === "function",
    );
    const facet = harness.webMod["default"];
    assert.ok(typeof facet === "function");
    let catalogs: unknown;
    Reflect.apply(facet, undefined, [
      {},
      {
        capturePage: () => undefined,
        contribute(_registry: unknown, value: unknown) {
          catalogs = value;
        },
      },
    ]);
    assert.ok(isUnknownArray(catalogs));
    const translations = catalogs;
    function copy(locale: string, key: string, ...params: unknown[]): string {
      const catalog = translations.find((item) => isRecord(item) && item["locale"] === locale);
      assert.ok(isRecord(catalog) && isRecord(catalog["messages"]));
      const term = catalog["messages"][key];
      const line: unknown =
        typeof term === "function" ? Reflect.apply(term, undefined, params) : term;
      assert.equal(typeof line, "string");
      return String(line);
    }
    const { callDetail, describe, description, failure: describeFailure } = card;
    return {
      copy,
      headline: (locale: string, call: unknown) => {
        const label: unknown = Reflect.apply(describe, undefined, [call]);
        assert.ok(isRecord(label) && isRecord(label["verb"]));
        const { key, params } = label["verb"];
        assert.ok(typeof key === "string" && isUnknownArray(params));
        return copy(locale, key, ...params);
      },
      elements: (call: unknown) =>
        collectElements(Reflect.apply(callDetail, undefined, [{ call }])),
      description: (call: unknown): unknown => Reflect.apply(description, undefined, [call]),
      failure: (call: unknown): unknown => Reflect.apply(describeFailure, undefined, [call]),
    };
  };
  const intercomCall = (value: object) =>
    ({
      name: "fitchmultz__subagents__tools__intercom",
      args: { kind: "object", value },
    }) as const;
  const liveReceipt = (
    call: ReturnType<typeof intercomCall>,
    receipt: Awaited<ReturnType<ReturnType<typeof memory>["execution"]>>,
  ) => ({
    ...call,
    status: receipt.isError === true ? "error" : "done",
    details: receipt.details,
    output: receipt.rawOutput,
  });

  await t.test("Intercom shows mixed deliveries and one localized no-retry advisory", async () => {
    const { elements, headline, description, copy } = batchCards();
    const args = {
      action: "send",
      external: true,
      to: ["Away@desk", "AlsoAway@desk", "Taken@phone", "Wait@desk", "Lost@phone", "Missing"],
      message: "Private message",
    };
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("Expected batch send"),
        sendBatch: async ({ to }) => {
          assert.deepEqual(to, args.to);
          return {
            results: [
              { to: "Away@desk", recipient: "pi-EXACT@desk", accepted: true, delivered: true },
              { to: "AlsoAway@desk", recipient: "pi-EXACT@desk", accepted: true, delivered: true },
              { to: "Taken@phone", accepted: false, reason: "Recipient no longer present" },
              { to: "Wait@desk", accepted: true, delivered: false, queued: true },
              {
                to: "Lost@phone",
                accepted: false,
                delivered: false,
                deliveryUnknown: true,
                reason: "Connection reset",
              },
            ],
          };
        },
      },
    });
    const call = intercomCall(args);
    const receipt = await h.execution("intercom", args);
    const lines = elements(liveReceipt(call, receipt)).map((element) => element.props["children"]);
    for (const text of [...args.to, "Recipient no longer present", "Connection reset"]) {
      assert.ok(lines.includes(text), text);
    }
    assert.equal(lines.filter((line) => line === "uncertainGuidance").length, 1);
    assert.equal(lines.filter((line) => line === "resolvedRecipient").length, 2);
    assert.equal(copy("en", "resolvedRecipient", "pi-EXACT@desk"), "Recipient: pi-EXACT@desk");
    assert.match(copy("en", "uncertainGuidance"), /Do not retry automatically/u);
    assert.match(copy("de", "uncertainGuidance"), /Nicht automatisch erneut senden/u);
    // The script's call list retains the subject, not details, replies, or output.
    const history = { ...call, status: "done", subject: receipt.subject() };
    assert.equal(headline("en", history), "Message results for 6 peers · Partial success");
    assert.equal(headline("de", history), "Zustellstatus für 6 Agenten · Teilweise erfolgreich");
    assert.deepEqual(description(history), {
      namespace: "fitchmultz.subagents",
      key: "result",
      params: ["", "partial"],
    });
    assert.equal(elements(history).length, 0);
  });

  await t.test(
    "Intercom reply pages keep both forms of continuation and never draw blank replies",
    async () => {
      const { elements, headline, copy } = batchCards();
      const args = {
        action: "last",
        external: true,
        to: ["Away@desk", "Paged@desk", "Empty@desk", "Taken@phone"],
        offset: 1,
      };
      const h = memory({
        externalTransport: {
          send: async () => assert.fail("Expected batch read"),
          lastBatch: async () => ({
            results: [
              { to: "Away@desk", ok: true, text: "🪴", offset: 1, nextOffset: 3 },
              { to: "Paged@desk", ok: true, text: "Reply page", nextOffset: 10, totalLength: 20 },
              { to: "Empty@desk", ok: true, text: "" },
              { to: "Taken@phone", ok: false, error: "No reply" },
            ],
          }),
        },
      });
      const call = intercomCall(args);
      const receipt = await h.execution("intercom", args);
      const lines = new Set(
        elements(liveReceipt(call, receipt)).map((element) => element.props["children"]),
      );
      for (const line of [
        ...args.to,
        "🪴",
        "Reply page",
        "truncation",
        "truncationAt",
        "No reply",
      ]) {
        assert.ok(lines.has(line), line);
      }
      assert.ok(!lines.has(""));
      assert.equal(copy("en", "truncationAt", 3), "More available at offset 3.");
      assert.equal(copy("de", "truncationAt", 3), "Weitere Inhalte ab Position 3.");
      const history = { ...call, status: "done", subject: receipt.subject() };
      assert.equal(headline("en", history), "Reply results for 4 peers · Partial success");
      assert.equal(headline("de", history), "Antwortstatus für 4 Agenten · Teilweise erfolgreich");
    },
  );

  await t.test("Intercom one-peer batches retain their name and delivery status", async () => {
    const { elements, headline, failure: failureWord } = batchCards();
    const args = {
      action: "send",
      external: true,
      to: ["One@desk"],
      message: "Private body ".repeat(20),
    };
    const call = intercomCall(args);
    const h = memory({
      externalTransport: {
        send: async () => ({
          deliveryUnknown: true,
          reason: "Connection dropped after submission",
        }),
        sendBatch: async ({ operationId }) => {
          if (operationId === 12) {
            return { results: [{ to: "One@desk", accepted: false, reason: "Peer refused" }] };
          }
          if (operationId === 13) {
            throw new Error("Transport closed after dispatch");
          }
          return {
            results: [{ to: "One@desk", accepted: true, delivered: false, queued: true }],
          };
        },
      },
    });
    for (const [id, en, de] of [
      [11, "Message queued", "Nachricht in der Warteschlange"],
      [12, "Failed", "Fehlgeschlagen"],
      [13, "Delivery uncertain", "Zustellung ungewiss"],
    ] as const) {
      const receipt = await h.execution("intercom", args, id);
      const live = liveReceipt(call, receipt);
      assert.equal(headline("en", live), `Message results for One@desk · ${en}`);
      assert.equal(headline("de", live), `Zustellstatus für One@desk · ${de}`);
      const history = {
        ...call,
        status: live.status,
        args: {
          kind: "cut",
          // Codemode leaves the last three characters of its 200-character preview for dots.
          text: `${JSON.stringify(args).slice(0, 197)}...`,
        },
        subject: receipt.isError === true ? { action: "send", count: 1 } : receipt.subject(),
        ...(receipt.isError === true ? { error: receipt.rawOutput } : {}),
      };
      assert.equal(headline("en", history), `Message results for One@desk · ${en}`);
      if (id !== 11) {
        assert.ok(failureWord(history) !== undefined);
      }
    }
    const scalar = { ...args, to: "One@desk" };
    const receipt = await h.execution("intercom", scalar, 14);
    const detail = elements(liveReceipt(intercomCall(scalar), receipt)).map(
      (el) => el.props["children"],
    );
    assert.deepEqual(
      detail.filter((line) => typeof line === "string"),
      ["uncertain", "Connection dropped after submission", "uncertainGuidance"],
    );
  });

  await t.test("Intercom live wording ends on failure or interruption", async () => {
    const { headline, elements } = batchCards();
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("Expected batch operation"),
      },
    });
    const args = { action: "last", external: true, to: ["Away@desk", "Taken@phone"] };
    const last = intercomCall(args);
    assert.equal(headline("en", { ...last, status: "running" }), "Reading replies from 2 peers");
    assert.equal(
      headline("de", { ...last, status: "running" }),
      "Antworten von 2 Agenten werden gelesen",
    );
    assert.equal(
      headline("en", { ...intercomCall({ ...args, to: ["Away@desk"] }), status: "running" }),
      "Reading a reply from Away@desk",
    );
    await assert.rejects(h.execution("intercom", args), (error: unknown) => {
      assert.ok(error instanceof Error);
      const failed = { ...last, status: "error", error: error.message };
      assert.equal(headline("en", failed), "Reply results for 2 peers · Failed");
      assert.ok(elements(failed).some((line) => line.props["children"] === error.message));
      return true;
    });
    const empty = { ...args, to: [] };
    await assert.rejects(h.execution("intercom", empty), (error: unknown) => {
      assert.ok(error instanceof Error);
      const failed = { ...intercomCall(empty), status: "error", error: error.message };
      assert.equal(headline("en", failed), "No peers to read replies from");
      assert.equal(headline("de", failed), "Keine Agenten für die Antwortabfrage");
      return true;
    });
    const send = intercomCall({ ...args, action: "send", message: "Private message" });
    assert.equal(
      headline("de", { ...send, status: "running" }),
      "Nachricht an 2 Agenten wird gesendet",
    );
    assert.equal(
      headline("en", { ...send, status: "interrupted" }),
      "Message results for 2 peers · Interrupted",
    );
  });

  const runsCard = cardMod["runsCard"];
  assert.ok(
    isRecord(runsCard) &&
      typeof runsCard["describe"] === "function" &&
      typeof runsCard["description"] === "function" &&
      typeof runsCard["detail"] === "function",
  );
  for (const [action, verb, description] of [
    ["list", "list", "runs"],
    ["unhandled", "listUnhandled", "unhandled"],
  ] as const) {
    const call = {
      name: "fitchmultz__subagents__tools__agent_runs",
      status: "done",
      args: { kind: "object", value: { action } },
      subject: { action, total: 1 },
      output: '{"runs":[{"runId":1,"name":"Editor","status":"answered"}],"offset":0,"total":1}',
    };
    assert.deepEqual(Reflect.apply(runsCard["describe"], undefined, [call]), {
      kind: "agent",
      verb: { namespace: "fitchmultz.subagents", key: verb, params: [false] },
    });
    assert.deepEqual(Reflect.apply(runsCard["description"], undefined, [call]), {
      namespace: "fitchmultz.subagents",
      key: description,
      params: [1],
    });
    assert.equal(Reflect.apply(runsCard["detail"], undefined, [{ call }]), null);
  }
  const directBatch = {
    name: "fitchmultz__subagents__tools__agent_runs",
    status: "done",
    args: { kind: "object", value: { action: "handled", ids: ["2", "1", "2"] } },
  };
  const retainedBatch = {
    ...directBatch,
    args: { kind: "cut", text: '{"action":"handled","ids":[' },
    subject: { action: "handled", status: "handled", count: 2 },
  };
  const steered = {
    name: retainedBatch.name,
    status: "done",
    args: {
      kind: "object",
      value: { action: "continue", runId: 1, prompt: "Focus on the parser." },
    },
    subject: { action: "continue", status: "steered", label: "Editor" },
  };
  assert.deepEqual(Reflect.apply(runsCard["describe"], undefined, [steered]), {
    kind: "agent",
    verb: { namespace: "fitchmultz.subagents", key: "steer", params: ["Editor", false] },
    object: "Editor",
  });
  for (const call of [directBatch, retainedBatch]) {
    assert.deepEqual(Reflect.apply(runsCard["describe"], undefined, [call]), {
      kind: "agent",
      verb: { namespace: "fitchmultz.subagents", key: "handledRuns", params: [2, false] },
    });
    assert.equal(Reflect.apply(runsCard["description"], undefined, [call]), "");
  }

  await t.test(
    "B7a-18: linear JSON prefix scanner skips leading containers/null and stops on incomplete tokens",
    () => {
      const presentationFn = cardWordsMod["presentation"];
      assert.ok(typeof presentationFn === "function");
      const sendWithAttachments: unknown = Reflect.apply(presentationFn, undefined, [
        {
          name: "fitchmultz__subagents__tools__intercom",
          status: "running",
          args: {
            kind: "cut",
            text: '{"attachments":[{"type":"snippet","name":"a","content":"{fake:\\"stop\\"}"}],"action":"send","to":"Editor","message":"trun',
          },
        },
      ]);
      assert.ok(isRecord(sendWithAttachments));
      assert.equal(sendWithAttachments["action"], "send");
      assert.equal(sendWithAttachments["label"], "Editor");

      const handledWithIds: unknown = Reflect.apply(presentationFn, undefined, [
        {
          name: "fitchmultz__subagents__tools__agent_runs",
          status: "running",
          args: { kind: "cut", text: '{"ids":["1","2"],"action":"handled"}' },
        },
      ]);
      assert.ok(isRecord(handledWithIds));
      assert.equal(handledWithIds["action"], "handled");

      const continueWithNull: unknown = Reflect.apply(presentationFn, undefined, [
        {
          name: "fitchmultz__subagents__tools__agent_runs",
          status: "running",
          args: {
            kind: "cut",
            text: '{"model":null,"action":"continue","readOnly":true,"prompt":"next',
          },
        },
      ]);
      assert.ok(isRecord(continueWithNull));
      assert.equal(continueWithNull["action"], "continue");
      assert.equal(continueWithNull["readOnly"], true);

      const incompleteContainer: unknown = Reflect.apply(presentationFn, undefined, [
        {
          name: "fitchmultz__subagents__tools__intercom",
          status: "running",
          args: { kind: "cut", text: '{"attachments":[{"content":"\\"action\\":\\"send\\"' },
        },
      ]);
      assert.ok(isRecord(incompleteContainer));
      assert.equal(incompleteContainer["action"], "");
    },
  );

  await t.test(
    "B7a-21: control-only claims render as clearing in card-words and card input",
    () => {
      const card = cardMod["intercomCard"];
      assert.ok(
        isRecord(card) &&
          typeof card["running"] === "function" &&
          typeof card["input"] === "function",
      );
      for (const args of [
        { kind: "object", value: { action: "claim", workingOn: "\u0000\u0007\u001b" } },
        { kind: "object", value: { action: "claim", message: "\u0085 \t" } },
        { kind: "cut", text: '{"action":"claim","workingOn":"\\u0000\\t "' },
      ]) {
        assert.deepEqual(
          Reflect.apply(card["running"], undefined, [
            { name: "fitchmultz__subagents__tools__intercom", status: "running", args },
          ]),
          {
            kind: "agent",
            verb: { namespace: "fitchmultz.subagents", key: "clear", params: [true] },
          },
        );
      }
      // Cut args without workingOn must not assume clearing
      assert.deepEqual(
        Reflect.apply(card["running"], undefined, [
          {
            name: "fitchmultz__subagents__tools__intercom",
            status: "running",
            args: { kind: "cut", text: '{"action":"claim","message":"Review' },
          },
        ]),
        {
          kind: "agent",
          verb: { namespace: "fitchmultz.subagents", key: "update", params: [true] },
        },
      );
      // card.tsx intercomCard.input returns null for control-only claims
      assert.equal(
        Reflect.apply(card["input"], undefined, [
          { args: { kind: "object", value: { action: "claim", workingOn: "\u0000\u001b " } } },
        ]),
        null,
      );
      assert.deepEqual(
        Reflect.apply(card["input"], undefined, [
          { args: { kind: "object", value: { action: "claim", workingOn: "  ship\nfix " } } },
        ]),
        { code: "ship fix" },
      );
    },
  );

  await t.test(
    "B7a-22 & B7a-24: refusalReason stays strict while failureText extracts reason/error/guidance and Detail renders last/inspect answers",
    () => {
      const refusalReasonFn = cardWordsMod["refusalReason"];
      assert.ok(typeof refusalReasonFn === "function");
      const intercom = cardMod["intercomCard"];
      assert.ok(isRecord(intercom) && typeof intercom["detail"] === "function");

      // refusalReason strictly checks reason only (ignores error and guidance)
      const errorOnlyCall = {
        name: "fitchmultz__subagents__tools__intercom",
        status: "error",
        args: { kind: "object", value: { action: "last", to: "away" } },
        details: { action: "last", status: "failed" },
        output: JSON.stringify({ error: "Peer offline" }),
        diagnostics: [],
        toolCall: "last-err-1",
      };
      assert.equal(Reflect.apply(refusalReasonFn, undefined, [errorOnlyCall]), undefined);

      // Detail failureText extracts error from parsed output
      const errDetail: unknown = Reflect.apply(intercom["detail"], undefined, [
        { call: errorOnlyCall },
      ]);
      assert.ok(collectElements(errDetail).some((el) => el.props["children"] === "Peer offline"));

      // Guidance fallback when reason and error are absent/blank
      const guidanceCall = {
        name: "fitchmultz__subagents__tools__intercom",
        status: "error",
        args: { kind: "object", value: { action: "send", to: "away", message: "hi" } },
        details: { action: "send", status: "failed", reason: "  ", guidance: "Check recipient" },
        output: JSON.stringify({ ok: false }),
        diagnostics: [],
        toolCall: "send-err-2",
      };
      assert.equal(Reflect.apply(refusalReasonFn, undefined, [guidanceCall]), undefined);
      const guidanceDetail: unknown = Reflect.apply(intercom["detail"], undefined, [
        { call: guidanceCall },
      ]);
      assert.ok(
        collectElements(guidanceDetail).some((el) => el.props["children"] === "Check recipient"),
      );

      // Incomplete JSON error still rejected
      const cutErrCall = {
        ...errorOnlyCall,
        output: '{"error":"trun',
        error: '{"guidance":"cut',
      };
      const cutDetail: unknown = Reflect.apply(intercom["detail"], undefined, [
        { call: cutErrCall },
      ]);
      assert.ok(collectElements(cutDetail).some((el) => el.props["children"] === "callFailed"));

      // B7a-24: Detail renders done last answer + truncation cue using single presentation()
      const doneLast = {
        name: "fitchmultz__subagents__tools__intercom",
        status: "done",
        args: { kind: "object", value: { action: "last", to: "away" } },
        details: { action: "last", truncated: true, nextOffset: 5, length: 20 },
        output: JSON.stringify({ text: "hello" }),
        diagnostics: [],
        toolCall: "last-ok-1",
      };
      const doneDetail: unknown = Reflect.apply(intercom["detail"], undefined, [
        { call: doneLast },
      ]);
      const renderedTexts = new Set<unknown>();
      for (const el of collectElements(doneDetail)) {
        if (isUnknownArray(el.props["children"])) {
          for (const child of el.props["children"]) {
            renderedTexts.add(child);
          }
        } else {
          renderedTexts.add(el.props["children"]);
        }
      }
      assert.ok(renderedTexts.has("hello"));
      assert.ok(renderedTexts.has("truncation"));
    },
  );

  await t.test("delegation card follows live subagent status and opens on row click", () => {
    const delegateCard = cardMod["delegateCard"];
    assert.ok(isRecord(delegateCard) && typeof delegateCard["item"] === "function");
    const doneCall = {
      name: "fitchmultz__subagents__tools__delegate",
      status: "done",
      session: "session-1",
      args: { kind: "object", value: { name: "recon-roam" } },
      subject: { action: "delegate", label: "recon-roam", conversation: "42" },
    };
    harness.registryParts = () => [{ slot: "side", part: "subagent-pane" }];
    try {
      const cases: readonly (readonly [unknown, string, string])[] = [
        [{ kind: "unavailable" }, "delegated", "neutral"],
        [
          {
            kind: "ready",
            held: {
              data: {
                subagents: {
                  rows: [
                    {
                      conversation: "42",
                      name: "recon-roam",
                      run: { kind: "idle" },
                      lastActivityAt: 0,
                      forked: false,
                    },
                  ],
                },
              },
            },
          },
          "delegated",
          "neutral",
        ],
        [
          {
            kind: "ready",
            held: {
              data: {
                subagents: {
                  rows: [
                    {
                      conversation: "42",
                      name: "recon-roam",
                      run: { kind: "busy" },
                      lastActivityAt: 10,
                      forked: false,
                    },
                  ],
                },
              },
            },
          },
          "running",
          "neutral",
        ],
        [
          {
            kind: "ready",
            held: {
              data: {
                subagents: {
                  rows: [
                    {
                      conversation: "42",
                      name: "recon-roam",
                      run: { kind: "idle" },
                      lastActivityAt: 20,
                      forked: false,
                    },
                  ],
                },
              },
            },
          },
          "done",
          "positive",
        ],
        [
          {
            kind: "ready",
            held: {
              data: {
                subagents: {
                  rows: [
                    {
                      conversation: "42",
                      name: "recon-roam",
                      run: { kind: "failed", reason: "provider_error" },
                      lastActivityAt: 30,
                      forked: false,
                    },
                  ],
                },
              },
            },
          },
          "failedBadge",
          "negative",
        ],
        [
          {
            kind: "ready",
            held: {
              data: {
                subagents: {
                  rows: [
                    {
                      conversation: "42",
                      name: "recon-roam",
                      run: { kind: "stopped" },
                      lastActivityAt: 40,
                      forked: false,
                    },
                  ],
                },
              },
            },
          },
          "stopped",
          "neutral",
        ],
      ];
      const renderItem = delegateCard["item"];
      for (const [agentHold, expectedStatus, expectedTone] of cases) {
        resetState();
        harness.sessionAgent = () => agentHold;
        const card = renderStateful(() =>
          Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
        );
        const badge = card.find((el) => el.props["className"] === "badge");
        assert.equal(badge?.props["children"], expectedStatus);
        assert.equal(badge.props["data-tone"], expectedTone);
      }
      // Archiving a finished subagent (row disappears from subagents.rows) preserves its last terminal badge.
      resetState();
      harness.sessionAgent = () => ({
        kind: "ready",
        held: {
          data: {
            subagents: {
              rows: [
                {
                  conversation: "42",
                  name: "recon-roam",
                  run: { kind: "idle" },
                  lastActivityAt: 99,
                  forked: false,
                },
              ],
            },
          },
        },
      });
      const beforeArchive = renderStateful(() =>
        Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
      );
      assert.equal(
        beforeArchive.find((el) => el.props["className"] === "badge")?.props["children"],
        "done",
      );
      harness.sessionAgent = () => ({
        kind: "ready",
        held: { data: { subagents: { rows: [] } } },
      });
      const afterArchive = renderStateful(() =>
        Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
      );
      const archivedBadge = afterArchive.find((el) => el.props["className"] === "badge");
      assert.equal(archivedBadge?.props["children"], "done");
      assert.equal(archivedBadge.props["data-tone"], "positive");
      // Clicking the card title button opens the subagent pane.
      resetState();
      const card = renderStateful(() => Reflect.apply(renderItem, undefined, [{ call: doneCall }]));
      const title = card.find((el) => el.type === "FileCard.Title");
      assert.ok(isRecord(title?.props["render"]) && isRecord(title.props["render"]["props"]));
      const onClick = title.props["render"]["props"]["onClick"];
      assert.ok(typeof onClick === "function");
      Reflect.apply(onClick, undefined, []);
      assert.deepEqual(openedConversations, ["42"]);
    } finally {
      harness.sessionAgent = () => ({ kind: "unavailable" });
      harness.registryParts = () => [];
      openedConversations.length = 0;
    }
  });
});
