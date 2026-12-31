import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { InputNotice } from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { collectElements, createRoamCardHarness } from "../support/roam-card-harness.ts";

function subagentHold(
  rows: readonly {
    readonly conversation: string;
    readonly name: string;
    readonly run: Record<string, unknown>;
    readonly lastActivityAt: number;
    readonly forked: boolean;
  }[],
) {
  return { kind: "ready", held: { data: { subagents: { rows } } } } as const;
}

function subagentRow(run: Record<string, unknown>, lastActivityAt: number) {
  return { conversation: "42", name: "recon-roam", run, lastActivityAt, forked: false };
}

nodeTest("Roam report and delegation cards render lifecycle and transcript details", async (t) => {
  const harness = await createRoamCardHarness(t);
  const { capturedOptions, cardMod, openedConversations, renderStateful, resetState } = harness;
  assert.ok(capturedOptions.inputDraft !== undefined);
  const inputDraft = capturedOptions.inputDraft;
  const ReportEntryView = cardMod["ReportEntryView"];
  assert.ok(typeof ReportEntryView === "function", "Expected ReportEntryView function export");
  const renderReport = (props: Record<string, unknown>) =>
    renderStateful(() => Reflect.apply(ReportEntryView, undefined, [props]));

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

  await t.test(
    "report cards render compact rows, open child pane directly, and expand Run details inline",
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
        const collapsed = renderReport(reportProps);
        assert.equal(
          collapsed.find((el) => el.props["title"] === "$1.25, 150.0K tokens")?.props["children"],
          "$1.25 · 150.0K",
        );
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
        const summary = expanded.find((el) => el.type === "summary");
        assert.ok(
          expanded.some((el) => el.type === "details") &&
            isUnknownArray(summary?.props["children"]) &&
            summary.props["children"].includes("runDetails"),
        );
        assert.deepEqual(
          expanded.filter((el) => el.type === "code").map((el) => el.props["children"]),
          ["/work", "parser.ts"],
        );
        assert.equal(
          expanded.filter(
            (el) =>
              el.props["title"] === "vendor/child" &&
              el.props["children"] === "Display Child Model",
          ).length,
          2,
          "header and Run details both resolve model name via ModelName",
        );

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

  const failure = "Provider rejected this request: account not signed in.";

  await t.test("report cards handle plain, empty-stopped, and failed-expanded variants", () => {
    const draftWithoutUsage = inputDraft({
      kind: "report",
      conversation: "conv-123",
      label: "Researcher",
      outcome: "answered",
      text: "Subagent Researcher (runId 2) answered: Plain",
      body: "Plain",
    });
    assert.deepEqual(draftWithoutUsage.entry?.data, {
      label: "Researcher",
      body: "Plain",
      outcome: "answered",
    });
    resetState();
    const renderedWithout = renderReport({ entry: { data: draftWithoutUsage.entry.data } });
    assert.equal(
      renderedWithout.some((el) => el.props["className"] === "usage" || el.type === "details"),
      false,
    );

    resetState();
    const emptyStopped = renderReport({
      entry: { data: { label: "Idle", body: "", outcome: "stopped" } },
    });
    assert.equal(
      emptyStopped.some((el) => el.props["className"] === "reportToggle"),
      false,
    );
    assert.ok(emptyStopped.some((el) => el.props["className"] === "reportSummary"));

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
    assert.ok(failedExpanded.some((el) => el.props["children"] === failure));
    const failedToggle = failedExpanded.find((el) => el.props["className"] === "reportToggle");
    assert.ok(failedToggle !== undefined && typeof failedToggle.props["onClick"] === "function");
    assert.equal(failedToggle.props["aria-expanded"], true);
    Reflect.apply(failedToggle.props["onClick"], undefined, []);
    assert.equal(
      renderReport(failedProps).some((el) => el.props["children"] === failure),
      false,
    );
  });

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

  await t.test("delegation card follows live subagent status and opens on row click", () => {
    const delegateCard = cardMod["delegateCard"];
    assert.ok(isRecord(delegateCard) && typeof delegateCard["item"] === "function");
    const renderItem = delegateCard["item"];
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
        [subagentHold([subagentRow({ kind: "idle" }, 0)]), "delegated", "neutral"],
        [subagentHold([subagentRow({ kind: "busy" }, 10)]), "running", "neutral"],
        [subagentHold([subagentRow({ kind: "idle" }, 20)]), "done", "positive"],
        [
          subagentHold([subagentRow({ kind: "failed", reason: "provider_error" }, 30)]),
          "failedBadge",
          "negative",
        ],
        [subagentHold([subagentRow({ kind: "stopped" }, 40)]), "stopped", "neutral"],
      ];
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

      // Archiving a finished subagent preserves its last terminal badge.
      resetState();
      harness.sessionAgent = () => subagentHold([subagentRow({ kind: "idle" }, 99)]);
      assert.equal(
        renderStateful(() => Reflect.apply(renderItem, undefined, [{ call: doneCall }])).find(
          (el) => el.props["className"] === "badge",
        )?.props["children"],
        "done",
      );
      harness.sessionAgent = () => subagentHold([]);
      const archivedBadge = renderStateful(() =>
        Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
      ).find((el) => el.props["className"] === "badge");
      assert.equal(archivedBadge?.props["children"], "done");
      assert.equal(archivedBadge.props["data-tone"], "positive");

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
