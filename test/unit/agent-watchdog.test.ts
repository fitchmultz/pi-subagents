import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import agents from "../../src/agent/index.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

async function main(t: TestContext, ids: string[]) {
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.inMemory(process.cwd());
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  const launch = (id: string, age = 0) => {
    const dir = runDirectory(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      owner,
      id,
      rootId: id,
      name: `test ${id}`,
      createdAt: Date.now() - age * 1000,
    });
    return dir;
  };
  ids.forEach(launch);
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
    configure: agents,
  });
  const { session, pi, faux } = native;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
  };
  t.after(async () => {
    await close();
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const send = t.mock.method(pi, "sendMessage");
  const types = () => send.mock.calls.map((call) => call.arguments[0].customType);
  const scan = () => session.extensionRunner.emit({ type: "agent_settled", aborted: false });
  const finish = (id: string) => {
    write(path.join(base, id, "result.json"), {
      owner,
      id,
      status: "completed",
      endedAt: Date.now(),
    });
  };
  return { session, owner, base, launch, finish, close, scan, faux, send, types };
}

async function timedMain(t: TestContext, ids: string[]) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const fixture = await main(t, ids);
  await fixture.scan();
  return fixture;
}

function runsCall(id: string, args: Record<string, string | number>) {
  return fauxAssistantMessage([{ type: "toolCall", name: "agent_runs", id, arguments: args }], {
    stopReason: "toolUse",
  });
}

nodeTest(
  "idle main wakes once for the active roster, then re-arms for another three minutes",
  async (t) => {
    const { base, owner, session, send, types, faux } = await timedMain(t, [
      "new",
      "code",
      "wait",
      "review",
    ]);
    for (const id of ["code", "wait", "review"]) {
      write(path.join(base, id, "admissions", `${id}.json`), { id, action: "run", at: Date.now() });
    }
    write(path.join(base, "code", "telemetry.json"), { turns: 4, compactions: 0, costUsd: 0.01 });
    write(path.join(base, "wait", "waiting.json"), {
      since: Date.now(),
      work: [{ id: "build", description: "compile tests" }],
    });
    write(path.join(base, "review", "escalation.json"), {
      id: "check-1",
      owner,
      runId: "review",
      at: Date.now(),
      pauseNumber: 1,
      kind: "shape_check",
      summary: "Review",
      changedFiles: [],
      diffDigest: "abc",
      diffExcerpt: "",
      since: "launch",
    });
    faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Checked again.")]);
    t.mock.timers.tick(179_999);
    assert.deepEqual(types(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(types(), ["agent-watchdog"]);
    const [notice, options] = send.mock.calls[0]?.arguments ?? [];
    assert.equal(notice?.display, true);
    assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
    const content = text(notice.content);
    assert.match(content, /^Active child check-in \(4 active/u);
    assert.match(content, /new "test new".*starting/u);
    assert.match(content, /code "test code".*3m.*4 turns.*running/u);
    assert.match(content, /wait "test wait".*waiting on "compile tests"/u);
    assert.match(
      content,
      /review "test review".*paused: early shape check #1 \(checkpointId=check-1\)/u,
    );
    assert.ok(
      content.endsWith(
        "Inspect suspicious runs with `agent_runs`; steer or stop drift. No need to poll.",
      ),
    );
    const details = record(notice.details);
    assert.equal(details.activeCount, 4);
    assert.equal(details.overdueCount, 4);
    assert.deepEqual(
      new Set(records(details.runs).map((run) => run.id)),
      new Set(["code", "new", "review", "wait"]),
    );
    await session.waitForIdle();
    assert.equal(faux.state.callCount, 1);
    t.mock.timers.tick(180_000);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-watchdog", "agent-watchdog"]);
    assert.equal(faux.state.callCount, 2);
  },
);

nodeTest(
  "sibling launches and completions preserve the first deadline; last result disarms it",
  async (t) => {
    const { scan, session, launch, finish, types, faux } = await timedMain(t, ["first", "short"]);
    faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
    t.mock.timers.tick(90_000);
    launch("later");
    finish("short");
    await scan();
    await session.waitForIdle();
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
  const { base, session, types, faux } = await timedMain(t, ["first"]);
  faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Rechecked.")]);
  // An unreadable notes file throws after inventory enumeration, outside per-run recovery.
  const damaged = path.join(base, "first", "overseer-notes.json");
  fs.writeFileSync(damaged, "{");
  t.mock.timers.tick(180_000);
  assert.deepEqual(types(), []);
  fs.rmSync(damaged);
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
      records(first.runs).map((run) => run.id),
      ["healthy"],
    );
    fs.rmSync(damaged);
    await scan();
    t.mock.timers.tick(1);
    await session.waitForIdle();
    const second = record(send.mock.calls[1]?.arguments[0].details);
    assert.equal(second.activeCount, 2);
    assert.equal(second.overdueCount, 1);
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
  "busy main defers until the boundary and drops a check when the run settled",
  async (t) => {
    const { session, finish, types, faux } = await timedMain(t, ["first"]);
    const duringGeneration: string[][] = [];
    faux.setResponses([
      () => {
        t.mock.timers.tick(180_000);
        duringGeneration.push(types());
        return fauxAssistantMessage("Busy.");
      },
      fauxAssistantMessage("Checked."),
      () => {
        t.mock.timers.tick(180_000);
        duringGeneration.push(types());
        finish("first");
        return fauxAssistantMessage("Still busy.");
      },
      fauxAssistantMessage("Done."),
    ]);
    await session.prompt("Work.");
    assert.deepEqual(types(), ["agent-watchdog"]);
    await session.prompt("More work.");
    assert.deepEqual(duringGeneration, [[], ["agent-watchdog"]]);
    assert.deepEqual(types(), ["agent-watchdog", "agent-completion"]);
  },
);

nodeTest(
  "agent_runs inspects one run during a pending check and list covers only its returned page",
  async (t) => {
    const { session, types, faux, send } = await timedMain(t, ["first", "second", "third"]);
    faux.setResponses([
      runsCall("page", { action: "list", offset: 2 }),
      fauxAssistantMessage("Listed."),
      () => {
        t.mock.timers.tick(90_000);
        return runsCall("one", { action: "inspect", id: "first" });
      },
      fauxAssistantMessage("Inspected."),
    ]);
    t.mock.timers.tick(90_000);
    await session.prompt("List.");
    await session.prompt("Inspect.");
    assert.deepEqual(types(), ["agent-watchdog"]);
    const details = record(send.mock.calls[0]?.arguments[0].details);
    assert.equal(details.overdueCount, 1);
    assert.equal(details.activeCount, 3);
  },
);

nodeTest("overdue inspection cancels a deferred check and starts a fresh deadline", async (t) => {
  const { session, types, faux } = await timedMain(t, ["first"]);
  faux.setResponses([
    () => {
      t.mock.timers.tick(180_000);
      return runsCall("one", { action: "inspect", id: "first" });
    },
    fauxAssistantMessage("Inspected."),
    fauxAssistantMessage("Checked."),
  ]);
  await session.prompt("Inspect.");
  t.mock.timers.tick(179_999);
  assert.deepEqual(types(), []);
  t.mock.timers.tick(1);
  await session.waitForIdle();
  assert.deepEqual(types(), ["agent-watchdog"]);
});

nodeTest("short-prefix stop resets the resolved run deadline", async (t) => {
  const { session, types, faux } = await timedMain(t, ["abcd1234-1111-4111-8111-111111111111"]);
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

nodeTest("only a main arms a single unref'd deadline; shutdown clears it", async (t) => {
  const timeout = t.mock.method(globalThis, "setTimeout");
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { scan, close } = await main(t, ["a", "b"]);
  await scan();
  const deadlines = () => timeout.mock.calls.filter(({ arguments: args }) => args[1] === 180_000);
  const [armed] = deadlines();
  assert.ok(armed?.result);
  assert.equal(armed.result.hasRef(), false);
  await close();
  assert.ok(clear.mock.calls.some((call) => call.arguments[0] === armed.result));
  process.env.PI_INTERCOM_ROOT_SESSION_ID = "main";
  process.env.PI_INTERCOM_PARENT_SESSION_ID = "main";
  try {
    const child = await main(t, ["child"]);
    await child.scan();
    assert.equal(deadlines().length, 1);
  } finally {
    delete process.env.PI_INTERCOM_ROOT_SESSION_ID;
    delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
  }
});
