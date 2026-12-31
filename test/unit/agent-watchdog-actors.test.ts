import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nativeFS from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { enqueue, write } from "../../src/agent/storage.ts";
import { record, records, text } from "../support/assertions.ts";
import { main, timedMain } from "../support/agent-watchdog-fixture.ts";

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

nodeTest("an admitted launch with no actor claim does not wake the main", async (t) => {
  const { base, launch, scan, deadlines, types, faux } = await timedMain(t, []);
  launch("missing");
  fs.rmSync(path.join(base, "missing", "actor.lock"), { recursive: true });
  write(path.join(base, "missing", "admissions/missing.json"), {
    id: "missing",
    action: "run",
    at: Date.now(),
  });
  await scan();
  t.mock.timers.tick(540_000);
  assert.deepEqual(types(), []);
  assert.equal(faux.state.callCount, 0);
  assert.equal(deadlines().length, 0);
});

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
