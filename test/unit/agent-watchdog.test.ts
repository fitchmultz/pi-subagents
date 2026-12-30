import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import nativeFS from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { actorKey } from "../../src/agent/actor-spawn.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import agents from "../../src/agent/index.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  enqueue,
  ownerDirectory,
  runDirectory,
  savedLaunch,
  write,
} from "../../src/agent/storage.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

async function main(t: TestContext, ids: string[], mode: "tui" | "rpc" | "print" = "print") {
  // A detached process has a real birth identity but no handle in the owner's actor registry.
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  const reap = async () => {
    child.stdin.end();
    await exited;
  };
  t.after(reap);
  await once(child, "spawn");
  assert.ok(child.pid !== undefined);
  const identity = ownIdentity(child.pid);
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.inMemory(process.cwd());
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true });
  const claim = (rootId: string) => {
    write(path.join(base, rootId, "actor.lock/process.json"), { ...identity, token: rootId });
  };
  const launch = (id: string, age = 0, rootId = id) => {
    const run = {
      ...usageLaunch(path.join(base, rootId, "child.jsonl")),
      owner,
      id,
      rootId,
      ...(rootId === id ? {} : { predecessor: rootId }),
      name: `test ${id}`,
      createdAt: Date.now() - age * 1000,
    };
    write(path.join(runDirectory(base, id), "launch.json"), run);
    enqueue(base, run, { action: "run" });
    claim(rootId);
    return run;
  };
  ids.forEach((id, age) => {
    launch(id, age);
  });
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
    configure: agents,
    mode,
  });
  const { session, pi, faux, context } = native;
  let closed = false;
  const close = async (processExiting?: true) => {
    if (!closed) {
      closed = true;
      await reap();
      const event = {
        type: "session_shutdown",
        reason: "quit",
        ...(processExiting === true ? { processExiting } : {}),
      } as const;
      await session.extensionRunner.emit(event);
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
  return {
    session,
    context,
    owner,
    base,
    launch,
    claim,
    child,
    identity,
    reap,
    finish,
    close,
    scan,
    faux,
    send,
    types,
  };
}

for (const [mode, processExiting] of [
  ["tui", undefined],
  ["rpc", undefined],
  ["tui", true],
] as const) {
  nodeTest(
    `Darwin quit ${processExiting === true ? "abandons the watch on process exit and ignores a late error" : `closes the embedded ${mode} watch`}`,
    { skip: process.platform !== "darwin" },
    async (t) => {
      const watches = t.mock.method(nativeFS, "watch");
      syncBuiltinESMExports();
      t.after(() => {
        watches.mock.restore();
        syncBuiltinESMExports();
      });
      const fixture = await main(t, ["tracked"], mode);
      await fixture.scan();
      const watcher = watches.mock.calls.find((call) => call.arguments[0] === fixture.base)?.result;
      assert.ok(watcher, "the owner must have an armed native watch before quit");
      const close = t.mock.method(watcher, "close");
      const unref = t.mock.method(watcher, "unref");
      t.after(() => {
        close.mock.restore();
        watcher.close();
      });
      await fixture.close(processExiting);
      if (processExiting === true) {
        assert.equal(close.mock.callCount(), 0);
        assert.equal(unref.mock.callCount(), 1);
        assert.equal(watcher.listenerCount("change"), 0);
        assert.equal(watcher.listenerCount("error"), 1);
        assert.doesNotThrow(() => watcher.emit("error", new Error("late watch error")));
      } else {
        assert.equal(close.mock.callCount(), 1);
        assert.equal(unref.mock.callCount(), 0);
      }
    },
  );
}

async function timedMain(t: TestContext, ids: string[]) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const timeout = t.mock.method(globalThis, "setTimeout");
  const deadlines = () => timeout.mock.calls.filter(({ arguments: args }) => args[1] === 180_000);
  const fixture = await main(t, ids);
  await fixture.scan();
  if (ids.length > 0) {
    await t.waitFor(() => assert.equal(deadlines().length, 1), { interval: 5 });
  }
  return { ...fixture, deadlines };
}

function runsCall(id: string, args: Record<string, string | number>) {
  return fauxAssistantMessage([{ type: "toolCall", name: "agent_runs", id, arguments: args }], {
    stopReason: "toolUse",
  });
}

for (const admitted of [false, true]) {
  nodeTest(
    `${admitted ? "admitted" : "unadmitted"} launch without an actor never wakes the main`,
    async (t) => {
      const { base, launch, scan, deadlines, types, faux } = await timedMain(t, []);
      launch("missing");
      fs.rmSync(path.join(base, "missing", "actor.lock"), { recursive: true });
      if (admitted) {
        write(path.join(base, "missing", "admissions/missing.json"), {
          id: "missing",
          action: "run",
          at: Date.now(),
        });
      }
      await scan();
      t.mock.timers.tick(540_000);
      assert.deepEqual(types(), []);
      assert.equal(faux.state.callCount, 0);
      assert.equal(deadlines().length, 0);
    },
  );
}

for (const state of ["exited", "resident"] as const) {
  nodeTest(
    `saved successor stays quiet when the root actor is ${state} without active work`,
    async (t) => {
      const { base, launch, finish, identity, reap, scan, session, deadlines, types, faux, send } =
        await timedMain(t, []);
      const scans = t.mock.method(CompletionWatches.prototype, "scan");
      if (state === "exited") {
        await reap();
      }
      launch("root");
      finish("root");
      const next = launch("next", 0, "root");
      const dir = path.join(base, "root");
      write(path.join(dir, "successor.json"), { id: "next" });
      if (state === "exited") {
        write(path.join(dir, "exit-root.json"), {
          pid: identity.pid,
          code: 0,
          signal: null,
          at: Date.now(),
        });
        write(path.join(dir, "stop-acknowledged.json"), { token: "root", at: Date.now() });
      } else {
        fs.rmSync(path.join(dir, "commands/next.json"));
      }
      faux.setResponses([fauxAssistantMessage("Noted.")]);
      await scan();
      await session.waitForIdle();
      const result = scans.mock.calls.at(-1)?.result;
      assert.ok(result);
      assert.ok(result.awaitedRunIds.has("next"));
      assert.equal(result.remoteActors.length, 0);
      t.mock.timers.tick(540_000);
      assert.deepEqual(types(), ["agent-completion"]);
      assert.equal(faux.state.callCount, 1);
      assert.equal(deadlines().length, 0);
      if (state === "resident") {
        enqueue(base, next, { action: "run" });
        await scan();
        await t.waitFor(() => assert.equal(deadlines().length, 1), { interval: 5 });
        faux.setResponses([fauxAssistantMessage("Checked.")]);
        t.mock.timers.tick(180_000);
        await session.waitForIdle();
        assert.deepEqual(types(), ["agent-completion", "agent-watchdog"]);
        assert.match(text(send.mock.calls[1]?.arguments[0].content), /next "test next".*starting/u);
      }
    },
  );
}

nodeTest(
  "publishing a live claim arms a pending launch; remote death without a receipt disarms it",
  async (t) => {
    const { launch, base, claim, reap, scan, types, deadlines, faux } = await timedMain(t, []);
    launch("boot");
    fs.rmSync(path.join(base, "boot", "actor.lock"), { recursive: true });
    await scan();
    assert.equal(deadlines().length, 0);
    claim("boot");
    await t.waitFor(() => assert.equal(deadlines().length, 1), { interval: 5 });
    await reap();
    t.mock.timers.tick(540_000);
    assert.deepEqual(types(), []);
    assert.equal(faux.state.callCount, 0);
  },
);

nodeTest(
  "an unverified remote PID proves neither work nor interruption after restart",
  async (t) => {
    const { launch, base, identity, scan, types, deadlines, reap, session, send, faux } =
      await timedMain(t, []);
    const scans = t.mock.method(CompletionWatches.prototype, "scan");
    const id = "uncertain";
    launch(id);
    write(path.join(base, id, "actor.lock/process.json"), {
      ...identity,
      identity: "unverified",
      token: id,
    });
    write(path.join(base, id, "admissions", `${id}.json`), { id, action: "run", at: Date.now() });
    await scan();
    const result = scans.mock.calls.at(-1)?.result;
    assert.ok(result);
    assert.ok(result.awaitedRunIds.has(id));
    assert.equal(result.remoteActors.length, 0, "no birth identity to check or poll");
    assert.equal(result.retainedActors.size, 0);
    t.mock.timers.tick(540_000);
    assert.deepEqual(types(), []);
    assert.equal(deadlines().length, 0);

    // An actual exit is still conclusive for an admitted run.
    await reap();
    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await scan();
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-completion"]);
    assert.equal(record(send.mock.calls[0]?.arguments[0].details)["status"], "interrupted");
  },
);

nodeTest(
  "a reused remote PID without an exit receipt cannot arm an unadmitted run",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const { launch, base, identity, scan, types, deadlines } = await timedMain(t, []);
    const scans = t.mock.method(CompletionWatches.prototype, "scan");
    launch("lost");
    const file = path.join(base, "lost", "actor.lock/process.json");
    const earlier =
      process.platform === "linux"
        ? identity.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) - 1n))
        : identity.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    assert.notEqual(earlier, identity.identity);
    write(file, { ...identity, identity: earlier, token: "lost" });
    fs.utimesSync(file, 1, 1);
    await scan();
    await t.waitFor(
      () => {
        const result = scans.mock.calls.at(-1)?.result;
        assert.ok(result);
        assert.ok(result.awaitedRunIds.has("lost"));
        assert.equal(result.remoteActors.length, 0);
        assert.equal(
          result.retainedActors.size,
          1,
          "the birth check proved the prior generation exited",
        );
      },
      { interval: 5 },
    );
    t.mock.timers.tick(540_000);
    assert.deepEqual(types(), []);
    assert.equal(deadlines().length, 0);
  },
);

nodeTest(
  "only the live sibling appears in a check-in next to an exited unadmitted run",
  async (t) => {
    const { launch, base, identity, scan, types, session, send, faux } = await timedMain(t, [
      "live",
    ]);
    launch("dead");
    write(path.join(base, "dead", "exit-dead.json"), {
      pid: identity.pid,
      code: 0,
      signal: null,
      at: Date.now(),
    });
    await scan();
    faux.setResponses([fauxAssistantMessage("Checked.")]);
    t.mock.timers.tick(180_000);
    await session.waitForIdle();
    assert.deepEqual(types(), ["agent-watchdog"]);
    const notice = send.mock.calls[0]?.arguments[0];
    const details = record(notice?.details);
    assert.equal(details["activeCount"], 1);
    assert.deepEqual(
      records(details["runs"]).map((run) => run["id"]),
      ["live"],
    );
    assert.doesNotMatch(text(notice?.content), /dead/u);
  },
);

nodeTest("an admitted actor exit without a result delivers only the interruption", async (t) => {
  const { base, reap, scan, session, types, send, faux } = await timedMain(t, ["running"]);
  write(path.join(base, "running", "admissions/running.json"), {
    id: "running",
    action: "run",
    at: Date.now(),
  });
  await reap();
  faux.setResponses([fauxAssistantMessage("Noted.")]);
  await scan();
  await session.waitForIdle();
  t.mock.timers.tick(540_000);
  assert.deepEqual(types(), ["agent-completion"]);
  assert.equal(record(send.mock.calls[0]?.arguments[0].details)["status"], "interrupted");
  assert.equal(record(send.mock.calls[0]?.arguments[0].details)["reportVersion"], 1);
  assert.match(text(send.mock.calls[0]?.arguments[0].content), /test running/u);
});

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
    assert.equal(details["overdueCount"], 1);
    assert.equal(details["activeCount"], 3);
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

nodeTest("only a main arms a single unref'd deadline; shutdown clears it", async (t) => {
  const timeout = t.mock.method(globalThis, "setTimeout");
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { scan, close } = await main(t, ["a", "b"]);
  await scan();
  const deadlines = () => timeout.mock.calls.filter(({ arguments: args }) => args[1] === 180_000);
  await t.waitFor(() => assert.equal(deadlines().length, 1), { interval: 5 });
  const [armed] = deadlines();
  assert.ok(armed?.result);
  assert.equal(armed.result.hasRef(), false);
  await close();
  assert.ok(clear.mock.calls.some((call) => call.arguments[0] === armed.result));
  process.env["PI_INTERCOM_ROOT_SESSION_ID"] = "main";
  process.env["PI_INTERCOM_PARENT_SESSION_ID"] = "main";
  try {
    const child = await main(t, ["child"]);
    await child.scan();
    assert.equal(deadlines().length, 1);
  } finally {
    delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
    delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  }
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
