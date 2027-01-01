import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { renderCompactResult, renderIntercomCall } from "../../src/shared/compact-cards.ts";
import { record, records, textAt } from "../support/assertions.ts";
import {
  at,
  createNativeIntercomReplay,
  executeIntercom,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import { attachLastResponse, connectPeer } from "../support/native-intercom-replay-tools.ts";
import { waitFor } from "../support/native-readiness.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fauxToolCall, makeSession } = fixture;
const { standInDevices } = createReplayDevices(fixture);

function startBatch(
  t: TestContext,
  owner: Awaited<ReturnType<typeof makeSession>>,
  params: {
    readonly to: readonly string[];
    readonly firstReply?: true;
    readonly exact?: true;
    readonly offset?: number;
  },
) {
  const args = { action: "last", ...params, to: [...params.to] };
  const call = fauxToolCall("intercom", args);
  initTheme("dark", false);
  const row = new ToolExecutionComponent(
    "intercom",
    call.id,
    args,
    {},
    { renderCall: renderIntercomCall, renderResult: renderCompactResult },
    new TuiMainScreen(new ProcessTerminal()),
    root,
  );
  const updates: string[] = [];
  const previews: string[] = [];
  const finals: Record<string, unknown>[] = [];
  t.after(
    owner.session.subscribe((event) => {
      if (
        (event.type !== "tool_execution_update" && event.type !== "tool_execution_end") ||
        event.toolCallId !== call.id
      ) {
        return;
      }
      if (event.type === "tool_execution_update") {
        const partial = record(event.partialResult);
        const text = textAt(partial["content"]);
        updates.push(text);
        row.updateResult(
          { content: [{ type: "text", text }], details: partial["details"], isError: false },
          true,
        );
        previews.push(row.render(120).map(stripTerminalSequences).join("\n"));
      } else {
        finals.push(record(event.result));
      }
    }),
  );
  owner.faux.setResponses([
    fauxAssistantMessage([call], { stopReason: "toolUse" }),
    fauxAssistantMessage("History received."),
  ]);
  return { updates, previews, finals, turn: owner.session.prompt("Read the latest replies.") };
}

nodeTest(
  "exhaustive last publishes local and remote history before another device resolves names",
  async (t) => {
    const devices = standInDevices(t);
    const owner = await makeSession(t, "progress-owner", {
      config: { device: "home", otherDevices: ["gated", "peer"] },
    });
    for (const name of ["local-history", "remote-history"]) {
      const id = `${name}-id`;
      const peer = await connectPeer(t, root, { name }, id);
      attachLastResponse(peer, { id, name, cwd: root, entryId: name, text: `Reply from ${name}.` });
    }
    const to = [
      "local-history@gated",
      "remote-history@gated",
      "local-history",
      "remote-history@peer",
      "local-history-id",
    ];
    const lookupStarted = path.join(devices.fixture, "gated.pid");
    const { updates, previews, finals, turn } = startBatch(t, owner, { to });
    try {
      await waitFor(
        () =>
          existsSync(lookupStarted) &&
          (updates.at(-1)?.includes("**local-history**\nReply from local-history.") ?? false) &&
          (updates.at(-1)?.includes("**remote-history@peer**\nReply from remote-history.") ??
            false),
        "both healthy history pages while the alias device is gated",
        2_000,
      );
      assert.doesNotMatch(updates.at(-1) ?? "", /@gated|local-history-id\*\*/u);
      const [first, second] = previews;
      assert.ok(first !== undefined && second !== undefined);
      assert.match(first, /1 finished, \d+ waiting/u);
      assert.match(second, /2 finished, 2 waiting/u);
      const local = "Reply from local-history.";
      const remote = "Reply from remote-history.";
      const [earlier, latest] = first.includes(local) ? [local, remote] : [remote, local];
      assert.ok(first.includes(earlier), first);
      assert.ok(second.includes(latest), second);
      assert.ok(!second.includes(earlier), second);
      assert.deepEqual(finals, []);
    } finally {
      writeFileSync(path.join(devices.fixture, "gated.release"), "");
      await turn;
    }
    const rows = records(at(finals[0], "details", "results"));
    assert.deepEqual(
      rows.map((row) => row["to"]),
      to.slice(0, -1),
    );
    assert.deepEqual(
      rows.map((row) => at(row, "details", "recipient")),
      [
        "local-history-id@gated",
        "remote-history-id@gated",
        "local-history-id",
        "remote-history-id@peer",
      ],
    );
    assert.deepEqual(owner.errors, []);
  },
);

nodeTest(
  "one SSH read batch publishes a fast page while another reader on that device is held",
  async (t) => {
    const devices = standInDevices(t, { framedReads: true });
    const owner = await makeSession(t, "same-device-history", {
      config: { device: "home", otherDevices: ["peer"] },
    });
    const slow = await connectPeer(t, root, { name: "remote-slow" }, "remote-slow");
    let request: string | undefined;
    slow.on("last_request", ({ requestId }: { readonly requestId: string }) => {
      request = requestId;
    });
    const fast = await connectPeer(t, root, { name: "remote-fast" }, "remote-fast");
    attachLastResponse(fast, {
      id: "remote-fast",
      cwd: root,
      entryId: "fast-page",
      text: "The fast reader replied.",
    });
    const to = ["remote-slow@peer", "remote-fast@peer"];
    const { updates, finals, turn } = startBatch(t, owner, { to, exact: true });
    try {
      await waitFor(
        () =>
          request !== undefined && updates.at(-1)?.includes("The fast reader replied.") === true,
        "a fast framed reply before the slow peer answers",
        2_000,
      );
      assert.doesNotMatch(updates.at(-1) ?? "", /remote-slow/u);
      assert.deepEqual(finals, []);
    } finally {
      if (request !== undefined) {
        const answer = "The slow reader replied.";
        slow.respondLast(request, {
          session: { id: "remote-slow", cwd: root, model: "fixture" },
          entryId: "slow-page",
          text: answer,
          offset: 0,
          totalLength: answer.length,
        });
      }
      await turn;
    }
    const rows = records(at(finals[0], "details", "results"));
    assert.deepEqual(
      rows.map((row) => row["to"]),
      to,
    );
    assert.deepEqual(
      rows.map((row) => at(row, "details", "entryId")),
      ["slow-page", "fast-page"],
    );
    assert.equal(devices.calls().length, 1, "an exact batch dispatches once with no roster lookup");
  },
);

nodeTest(
  "firstReply retains completed outcomes and cancels only its own pending read",
  async (t) => {
    const owner = await makeSession(t, "first-reply-owner");
    const stalled = await connectPeer(t, root, { name: "stalled" }, "stalled-peer");
    const winner = await connectPeer(t, root, { name: "winner" }, "winner-peer");
    const slowIds: string[] = [];
    stalled.on("last_request", ({ requestId }: { readonly requestId: string }) => {
      slowIds.push(requestId);
    });
    let winnerId: string | undefined;
    winner.on("last_request", ({ requestId }: { readonly requestId: string }) => {
      winnerId = requestId;
    });
    const newestError = { entryId: "latest-failure", error: "The new turn failed." };
    const notReplies = [
      {
        id: "empty-peer",
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
        latestTurnError: newestError,
      },
      { id: "past-peer", entryId: "old", text: "", offset: 1, totalLength: 1 },
      { id: "hidden-peer", entryId: "hidden-page", text: "\u200b", offset: 2, totalLength: 3 },
    ];
    for (const { id, ...page } of notReplies) {
      const peer = await connectPeer(t, root, { name: id }, id);
      peer.on("last_request", ({ requestId }: { readonly requestId: string }) => {
        peer.respondLast(requestId, { ...page, session: { id, cwd: root, model: "fixture" } });
      });
    }
    const independent = executeIntercom(owner, { action: "last", to: "stalled-peer", exact: true });
    await waitFor(() => slowIds.length === 1, "independent read reaches the stalled peer");
    const to = [
      "stalled-peer",
      "empty-peer",
      "past-peer",
      "hidden-peer",
      "missing-peer",
      "winner-peer",
    ];
    const { updates, finals, turn } = startBatch(t, owner, {
      to,
      firstReply: true,
      offset: 2,
      exact: true,
    });
    const independentText = "The independent read survives.";
    const independentPage = {
      session: { id: "stalled-peer", cwd: root, model: "fixture" },
      entryId: "independent",
      text: independentText,
      offset: 0,
      totalLength: independentText.length,
    };
    try {
      await waitFor(
        () =>
          winnerId !== undefined &&
          slowIds.length === 2 &&
          to.slice(1, -1).every((target) => updates.at(-1)?.includes(`**${target}**`) === true),
        "empty, invisible, out-of-range, and failed reads to settle without winning",
        2_000,
      );
      assert.deepEqual(finals, []);
      assert.ok(winnerId !== undefined);
      const answer = "Winner with newer failure.";
      winner.respondLast(winnerId, {
        session: { id: "winner-peer", cwd: root, model: "fixture" },
        entryId: "winner-response",
        text: answer,
        offset: 2,
        totalLength: 2 + answer.length,
        latestTurnError: newestError,
      });
      await turn;
      const rows = records(at(finals[0], "details", "results"));
      assert.deepEqual(
        rows.map((row) => row["to"]),
        to,
      );
      assert.deepEqual(rows[0], { to: "stalled-peer", isError: false, details: { skipped: true } });
      assert.equal(at(rows[1], "details", "entryId"), null);
      assert.equal(at(rows[2], "details", "offset"), 1);
      assert.equal(at(rows[3], "details", "text"), "\u200b");
      assert.equal(at(rows[4], "isError"), true);
      assert.deepEqual(at(rows[5], "details", "latestTurnError"), newestError);
      assert.match(
        textAt(finals[0]?.["content"]),
        /Skipped after first reply\.[\s\S]*Offset 2 is past the end[\s\S]*Winner with newer failure\.[\s\S]*Latest turn failed \(latest-failure\): The new turn failed\./u,
      );
    } finally {
      const requestId = slowIds[0];
      assert.ok(requestId !== undefined);
      stalled.respondLast(requestId, independentPage);
      await turn;
    }
    assert.equal(at(await independent, "details", "text"), independentText);
    const noWinner = await executeIntercom(owner, {
      action: "last",
      to: ["missing-peer", "empty-peer"],
      exact: true,
      firstReply: true,
    });
    assert.deepEqual(
      records(at(noWinner, "details", "results")).map(({ to: target, isError, details }) => [
        target,
        isError,
        at(details, "skipped"),
      ]),
      [
        ["missing-peer", true, undefined],
        ["empty-peer", false, undefined],
      ],
    );
    assert.deepEqual(owner.errors, []);
  },
);
