import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { actorKey } from "../../src/agent/actor-spawn.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { savedLaunch, write } from "../../src/agent/storage.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { record, records, text, textAt } from "../support/assertions.ts";
import { timedMain } from "../support/agent-watchdog-fixture.ts";

function runsCall(id: string, args: Record<string, string | number>) {
  return fauxAssistantMessage([{ type: "toolCall", name: "agent_runs", id, arguments: args }], {
    stopReason: "toolUse",
  });
}

nodeTest(
  "idle main wakes once for the active roster, then re-arms for another three minutes",
  async (t) => {
    const { base, owner, session, send, types, faux } = await timedMain(t, ["new", "code", "wait"]);
    for (const id of ["code", "wait"]) {
      write(path.join(base, id, "admissions", `${id}.json`), { id, action: "run", at: Date.now() });
    }
    write(path.join(base, "code", "telemetry.json"), { turns: 4, compactions: 0, costUsd: 0.01 });
    write(path.join(base, "wait", "waiting.json"), {
      since: Date.now(),
      work: [{ id: "build", description: "compile tests" }],
    });
    faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Checked again.")]);
    for (const id of ["new", "wait"]) {
      write(path.join(base, id, "activity.json"), {
        phase: "writing",
        since: Date.now(),
        tools: [],
        recentTools: [],
      });
    }
    const inspection = renderInspection(base, savedLaunch(base, "wait", owner));
    assert.equal(record(record(inspection.details)["activity"])["phase"], "writing");
    assert.doesNotMatch(textAt(inspection.content), /Activity:/u);
    t.mock.timers.tick(179_999);
    assert.deepEqual(types(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(types(), ["agent-watchdog"]);
    const [notice, options] = send.mock.calls[0]?.arguments ?? [];
    assert.equal(notice?.display, true);
    assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
    const content = text(notice.content);
    assert.match(content, /^Active child check-in \(3 active/u);
    assert.match(content, /new "test new".*starting/u);
    assert.match(content, /code "test code".*3m.*4 turns.*running/u);
    assert.match(content, /wait "test wait".*waiting on "compile tests"/u);
    assert.ok(
      content.endsWith(
        "Inspect suspicious runs with `agent_runs`; steer or stop drift. No user update needed if on track; no need to poll.",
      ),
    );
    const details = record(notice.details);
    assert.equal(details["activeCount"], 3);
    assert.equal(details["overdueCount"], 3);
    assert.deepEqual(
      new Set(records(details["runs"]).map((run) => run["id"])),
      new Set(["code", "new", "wait"]),
    );
    await session.waitForIdle();
    assert.equal(faux.state.callCount, 1);
    t.mock.timers.tick(108_000);
    write(path.join(base, "code", "activity.json"), {
      phase: "thinking",
      since: Date.now(),
      tools: [],
      recentTools: [],
    });
    t.mock.timers.tick(72_000);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-watchdog", "agent-watchdog"]);
    assert.match(
      text(send.mock.calls[1]?.arguments[0].content),
      /code "test code".*thinking 1m 12s/u,
    );
    assert.equal(faux.state.callCount, 2);
  },
);

nodeTest(
  "sibling launches and completions preserve the first deadline; last result disarms it",
  async (t) => {
    const { scan, session, launch, finish, types, faux, send } = await timedMain(t, [
      "first",
      "short",
    ]);
    faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
    t.mock.timers.tick(90_000);
    launch("later");
    finish("short");
    await scan();
    await session.waitForIdle();
    assert.match(
      text(send.mock.calls[0]?.arguments[0].content),
      /Agent run short: completed\..*test short/u,
    );
    const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
    assert.ok(tool);
    await tool.execute("read", { action: "inspect", id: "short" });
    const page = await tool.execute("reports", { action: "unhandled" });
    assert.deepEqual(record(page.details)["runs"], [
      { id: "short", name: "test short", status: "completed" },
    ]);
    await tool.execute("reviewed", { action: "handled", id: "short" });
    t.mock.timers.tick(90_000);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-completion", "agent-watchdog"]);
    finish("later");
    finish("first");
    await scan();
    await session.waitForIdle();
    t.mock.timers.tick(540_000);
    assert.deepEqual(types(), [
      "agent-completion",
      "agent-watchdog",
      "agent-completion",
      "agent-completion",
    ]);
  },
);

nodeTest(
  "malformed waiting state isolates the diagnostic and does not stall sibling check-ins",
  async (t) => {
    const { base, session, send, types, faux } = await timedMain(t, ["broken", "healthy"]);
    for (const id of ["broken", "healthy"]) {
      write(path.join(base, id, "admissions", `${id}.json`), { id, action: "run", at: Date.now() });
    }
    const file = path.join(base, "broken", "waiting.json");
    fs.writeFileSync(file, "{");
    const errors = t.mock.method(console, "error", () => undefined);
    const scans = t.mock.method(CompletionWatches.prototype, "scan");
    faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Checked.")));
    t.mock.timers.tick(180_000);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-watchdog"]);
    const content = text(send.mock.calls[0]?.arguments[0].content);
    assert.match(content, /broken "test broken".*state unavailable/u);
    assert.match(content, /healthy "test healthy".*running/u);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(
      text(errors.mock.calls[0]?.arguments[0]),
      /Agent watchdog broken: .*waiting\.json/u,
    );
    const count = scans.mock.callCount();
    t.mock.timers.tick(179_999);
    assert.equal(scans.mock.callCount(), count, "no full scan retries while the file is broken");
    write(file, { since: Date.now(), work: [{ id: "build", description: "compile" }] });
    t.mock.timers.tick(1);
    await session.waitForIdle();
    assert.match(
      text(send.mock.calls[1]?.arguments[0].content),
      /broken "test broken".*waiting on "compile"/u,
    );
    assert.equal(errors.mock.callCount(), 1);
    fs.writeFileSync(file, "{");
    t.mock.timers.tick(180_000);
    await session.waitForIdle();
    assert.equal(
      errors.mock.callCount(),
      2,
      "repair cleared the diagnostic for a later recurrence",
    );
  },
);

nodeTest("idle recovery scan delivers and re-arms after a failed expiry scan", async (t) => {
  const { base, session, context, types, faux, finish } = await timedMain(t, ["first", "done"]);
  faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Rechecked.")]);
  finish("done");
  const errors = t.mock.method(console, "error", () => undefined);
  const usage = t.mock.method(context, "getContextUsage", () => {
    throw new Error("usage unavailable");
  });
  t.mock.timers.tick(180_000);
  assert.deepEqual(types(), []);
  assert.match(text(errors.mock.calls[0]?.arguments[0]), /usage unavailable/u);
  fs.rmSync(path.join(base, "done", "result.json"));
  usage.mock.restore();
  t.mock.timers.tick(200);
  await session.waitForIdle();
  assert.deepEqual(types(), ["agent-watchdog"]);
  t.mock.timers.tick(180_000);
  await session.waitForIdle();
  assert.deepEqual(types(), ["agent-watchdog", "agent-watchdog"]);
});

nodeTest(
  "partial inventory still wakes for healthy runs and preserves the repaired child's deadline",
  async (t) => {
    const { base, session, scan, send, faux } = await timedMain(t, ["healthy", "unreadable"]);
    const damaged = path.join(base, "unreadable", "result.json");
    fs.writeFileSync(damaged, "{");
    faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Rechecked.")]);
    t.mock.timers.tick(180_000);
    await session.waitForIdle();
    const first = record(send.mock.calls[0]?.arguments[0].details);
    assert.deepEqual(
      records(first["runs"]).map((run) => run["id"]),
      ["healthy"],
    );
    fs.rmSync(damaged);
    await scan();
    t.mock.timers.tick(1);
    await session.waitForIdle();
    const second = record(send.mock.calls[1]?.arguments[0].details);
    assert.equal(second["activeCount"], 2);
    assert.equal(second["overdueCount"], 1);
  },
);

nodeTest(
  "a real completion at expiry takes the wake; only the next boundary steers the overdue sibling",
  async (t) => {
    const { session, finish, types, faux } = await timedMain(t, ["first", "short"]);
    faux.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("Checked.")]);
    finish("short");
    t.mock.timers.tick(180_000);
    assert.deepEqual(types(), ["agent-completion"]);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-completion", "agent-watchdog"]);
    assert.equal(faux.state.callCount, 2);
  },
);

nodeTest(
  "a busy main receives the due check as a steer and a saved result takes the next deadline",
  async (t) => {
    const { session, finish, types, faux, send } = await timedMain(t, ["first"]);
    const duringGeneration: string[][] = [];
    let nextRequest = "";
    faux.setResponses([
      () => {
        t.mock.timers.tick(180_000);
        duringGeneration.push(types());
        return fauxAssistantMessage("Busy.");
      },
      (context) => {
        nextRequest = JSON.stringify(context.messages);
        return fauxAssistantMessage("Checked.");
      },
      () => {
        finish("first");
        t.mock.timers.tick(180_000);
        duringGeneration.push(types());
        return fauxAssistantMessage("Still busy.");
      },
      fauxAssistantMessage("Done."),
    ]);
    await session.prompt("Work.");
    assert.deepEqual(types(), ["agent-watchdog"]);
    assert.deepEqual(send.mock.calls[0]?.arguments[1], {
      triggerTurn: true,
      deliverAs: "steer",
    });
    assert.equal(nextRequest.split("Active child check-in").length, 2);
    await session.prompt("More work.");
    assert.deepEqual(duringGeneration, [
      ["agent-watchdog"],
      ["agent-watchdog", "agent-completion"],
    ]);
    assert.deepEqual(types(), ["agent-watchdog", "agent-completion"]);
  },
);

nodeTest(
  "agent_runs refreshes the inspected run and only the returned list page before an expiry",
  async (t) => {
    const { session, types, faux, send } = await timedMain(t, ["first", "second", "third"]);
    faux.setResponses([
      runsCall("page", { action: "list", offset: 2 }),
      fauxAssistantMessage("Listed."),
      runsCall("one", { action: "inspect", id: "first" }),
      fauxAssistantMessage("Inspected."),
      fauxAssistantMessage("Checked."),
    ]);
    t.mock.timers.tick(90_000);
    await session.prompt("List.");
    t.mock.timers.tick(89_999);
    await session.prompt("Inspect.");
    assert.deepEqual(types(), []);
    t.mock.timers.tick(1);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-watchdog"]);
    const details = record(send.mock.calls[0]?.arguments[0].details);
    assert.equal(details["overdueCount"], 1);
    assert.equal(details["activeCount"], 3);
  },
);

nodeTest("inspection refreshes the deadline after an already delivered check", async (t) => {
  const { session, types, faux } = await timedMain(t, ["first"]);
  faux.setResponses([
    fauxAssistantMessage("Checked first."),
    runsCall("one", { action: "inspect", id: "first" }),
    fauxAssistantMessage("Inspected."),
    fauxAssistantMessage("Checked."),
  ]);
  t.mock.timers.tick(180_000);
  await session.waitForIdle();
  t.mock.timers.tick(90_000);
  await session.prompt("Inspect.");
  t.mock.timers.tick(179_999);
  assert.deepEqual(types(), ["agent-watchdog"]);
  t.mock.timers.tick(1);
  await session.waitForIdle();
  assert.deepEqual(types(), ["agent-watchdog", "agent-watchdog"]);
});

nodeTest("short-prefix stop resets the resolved run deadline", async (t) => {
  const id = "abcd1234-1111-4111-8111-111111111111";
  const { session, types, faux, identity, base, child } = await timedMain(t, [id]);
  const host: Record<symbol, unknown> = globalThis;
  const key = actorKey({ directory: path.join(base, id), token: id, pid: identity.pid });
  t.mock.property(
    host,
    Symbol.for("@fitchmultz/pi-subagents/local-actors"),
    new Map([[key, child]]),
  );
  // A cooperative stop queues the command without killing the process before the new deadline.
  write(path.join(base, id, "actor.lock/process.json"), {
    ...identity,
    identity: "unverified",
    token: id,
  });
  faux.setResponses([
    runsCall("stop", { action: "stop", id: "abcd1234" }),
    fauxAssistantMessage("Requested."),
    fauxAssistantMessage("Checked."),
  ]);
  t.mock.timers.tick(90_000);
  await session.prompt("Stop.");
  t.mock.timers.tick(179_999);
  assert.deepEqual(types(), []);
  t.mock.timers.tick(1);
  await session.waitForIdle();
  assert.deepEqual(types(), ["agent-watchdog"]);
});

nodeTest(
  "partial scan through CompletionCoordinator evicts completed siblings while retaining unreadable run deadlines",
  async (t) => {
    const { base, session, scan, send, finish, faux } = await timedMain(t, [
      "sibling",
      "unreadable",
    ]);
    const damaged = path.join(base, "unreadable", "result.json");
    t.mock.method(console, "error", () => undefined);
    faux.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("Checked.")]);

    // Move partway through the initial 180s window, then break one run while completing its sibling.
    t.mock.timers.tick(120_000);
    fs.writeFileSync(damaged, "{");
    finish("sibling");
    await scan();
    await session.waitForIdle();

    // Reopen the completed sibling; if its old 180s deadline was evicted, it receives a fresh 180s window.
    fs.rmSync(path.join(base, "sibling", "result.json"));
    notifyInventory(base, "sibling");
    await scan();

    // At t=180s, only unreadable's retained deadline expires; sibling's fresh deadline is at t=300s.
    t.mock.timers.tick(60_000);
    fs.rmSync(damaged);
    notifyInventory(base, "unreadable");
    await scan();
    t.mock.timers.tick(1);
    await session.waitForIdle();

    const watchdogCall = send.mock.calls.find(
      (call) => call.arguments[0].customType === "agent-watchdog",
    );
    assert.ok(watchdogCall !== undefined);
    const details = record(watchdogCall.arguments[0].details);
    assert.equal(details["activeCount"], 2);
    assert.equal(details["overdueCount"], 1);
    assert.deepEqual(
      records(details["runs"])
        .map((run) => text(run["id"]))
        .toSorted((a, b) => a.localeCompare(b)),
      ["sibling", "unreadable"],
    );
  },
);
