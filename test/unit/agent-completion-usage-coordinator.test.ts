import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CompletionCoordinator,
  type ObserverFactory,
} from "../../src/agent/completion-coordinator.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { completionDelivery, settle, type Completion } from "../../src/agent/notifications.ts";
import { Observer } from "../../src/agent/observe.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { makeCompletedRun } from "../support/completion-usage-fixture.ts";
import { record, text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { usageTempDir } from "../support/usage-journal-fixture.ts";

await test("CompletionCoordinator guards re-entrant close during sendMessage/events and stale observer loads", async (t) => {
  const base = usageTempDir(t);
  const sessionManager = SessionManager.inMemory(base);
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base, sessionManager });
  deferCleanup(t, () => native.dispose());
  const { pi, context } = native;
  const reporter = new BackgroundReporter(() => context);
  const binding = {
    context,
    base,
    owner: sessionManager.getSessionId(),
    agentDir: base,
    host: undefined,
  };

  makeCompletedRun(base, binding.owner, "run-close-1", { output: "hello 1", endedAt: 100 });
  makeCompletedRun(base, binding.owner, "run-close-2", { output: "hello 2", endedAt: 200 });

  deferCleanup(t, () => {
    settle(binding.owner, false);
  });
  const coordinator = new CompletionCoordinator(pi, reporter, () =>
    Promise.reject(new Error("unexpected observer load")),
  );
  t.after(() => coordinator.close());

  const closedDuringSend: string[] = [];
  const sendMock = t.mock.method(pi, "sendMessage", (msg: Completion["message"]) => {
    closedDuringSend.push(text(record(msg.details)["id"]));
    coordinator.close();
  });
  t.after(() => sendMock.mock.restore());

  coordinator.start(binding);
  coordinator.scan();
  assert.deepEqual(
    closedDuringSend,
    ["run-close-1"],
    "second sibling notice must not be sent after first notice closes coordinator",
  );
  assert.equal(
    completionDelivery(binding.owner, "run-close-2", undefined).kind,
    "deliverable",
    "second sibling notice must not be held after re-entrant close",
  );

  // Re-start and verify re-entrant close did not keep stale unconsumedBytes and both deliver.
  sendMock.mock.restore();
  const sent: string[] = [];
  const send2 = t.mock.method(pi, "sendMessage", (msg: Completion["message"]) => {
    sent.push(text(record(msg.details)["id"]));
  });
  t.after(() => send2.mock.restore());
  settle(binding.owner, false);
  coordinator.start(binding);
  coordinator.scan();
  assert.deepEqual(sent, ["run-close-1", "run-close-2"]);
  coordinator.close();

  // B2-08: stale getObserver() resolve after close() + start(sameBinding) must not overwrite observer.
  const tuiContext: ExtensionContext = { ...context, mode: "tui" };
  const tuiBinding = { ...binding, context: tuiContext };
  const firstDeferred = Promise.withResolvers<ObserverFactory>();
  const secondDeferred = Promise.withResolvers<ObserverFactory>();
  let attempt = 0;
  const created: string[] = [];
  const obsCoord = new CompletionCoordinator(pi, reporter, () => {
    attempt += 1;
    return attempt === 1 ? firstDeferred.promise : secondDeferred.promise;
  });
  t.after(() => obsCoord.close());

  obsCoord.start(tuiBinding);
  const p1 = obsCoord.getObserver();
  obsCoord.close();
  obsCoord.start(tuiBinding);
  const p2 = obsCoord.getObserver();

  secondDeferred.resolve((b, changed) => {
    created.push("create:2");
    return new Observer(b.context, b.base, changed);
  });
  const obs2 = await p2;
  assert.ok(obs2 !== undefined);

  firstDeferred.resolve((b, changed) => {
    created.push("create:1");
    return new Observer(b.context, b.base, changed);
  });
  const obs1 = await p1;
  assert.equal(obs1, undefined, "stale observer load must resolve to undefined");
  assert.deepEqual(created, ["create:2"], "stale factory must never run");

  // Rejected-promise caching remains intact until close().
  let rejectCalls = 0;
  const failCoord = new CompletionCoordinator(pi, reporter, () => {
    rejectCalls += 1;
    return Promise.reject(new Error("boom"));
  });
  t.after(() => failCoord.close());
  failCoord.start(tuiBinding);
  await assert.rejects(failCoord.getObserver(), /boom/);
  await assert.rejects(failCoord.getObserver(), /boom/);
  assert.equal(rejectCalls, 1, "rejected observer promise stays cached");
});

for (const partial of [false, true]) {
  await test(`children activity reaches zero after a ${partial ? "partial" : "complete"} reconciliation`, async (t) => {
    const base = usageTempDir(t);
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    deferCleanup(t, () => native.dispose());
    const { pi, context } = native;
    const owner = context.sessionManager.getSessionId();
    const binding = { context, base, owner, agentDir: base, host: undefined };
    const flags: unknown[] = [];
    const counts: unknown[] = [];
    pi.events.on("pi-subagents:children-active", (value) => flags.push(value));
    pi.events.on("pi-subagents:children-count", (value) => counts.push(value));

    const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(actor, "exit");
    deferCleanup(t, async () => {
      actor.stdin.end();
      await exited;
    });
    await once(actor, "spawn");
    assert.ok(actor.pid !== undefined);
    const identity = ownIdentity(actor.pid);
    const addRun = (id: string) => {
      const dir = runDirectory(base, id);
      write(path.join(dir, "launch.json"), {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        createdAt: Date.now(),
      });
      write(path.join(dir, "actor.lock", "process.json"), { ...identity, token: `token-${id}` });
      notifyInventory(base, id);
      return dir;
    };

    const reporter = new BackgroundReporter(() => undefined);
    reporter.start(base);
    const coordinator = new CompletionCoordinator(pi, reporter, () =>
      Promise.reject(new Error("unexpected observer load")),
    );
    deferCleanup(t, () => coordinator.close());
    coordinator.start(binding);
    coordinator.scan();
    assert.deepEqual([flags, counts], [[], []]);

    const first = addRun("run-active-1");
    coordinator.scan();
    await t.waitFor(() => assert.deepEqual(counts, [{ activeCount: 1 }]));
    assert.deepEqual(flags, [true]);

    if (partial) {
      write(path.join(first, "result.json"), {
        id: "run-active-1",
        owner,
        status: "completed",
        endedAt: Date.now(),
      });
      fs.mkdirSync(path.join(first, "output.txt"));
      notifyInventory(base, "run-active-1");
    } else {
      const second = addRun("run-active-2");
      coordinator.scan();
      await t.waitFor(() => assert.deepEqual(counts, [{ activeCount: 1 }, { activeCount: 2 }]));
      assert.deepEqual(flags, [true], "no new active edge when only the count changes");
      fs.rmSync(first, { recursive: true });
      fs.rmSync(second, { recursive: true });
      notifyInventory(base);
    }
    coordinator.scan();
    await t.waitFor(() =>
      assert.deepEqual(counts, [
        { activeCount: 1 },
        ...(partial ? [] : [{ activeCount: 2 }]),
        { activeCount: 0 },
      ]),
    );
    assert.deepEqual(flags, [true, false]);
    const diagnostics = path.join(base, "intercom", "background-errors.log");
    if (partial) {
      assert.match(fs.readFileSync(diagnostics, "utf8"), /Agent completion reconciliation:/);
    } else {
      assert.equal(fs.existsSync(diagnostics), false);
    }
  });
}
