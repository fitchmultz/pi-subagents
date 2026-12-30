import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import {
  activityLabel,
  activitySummary,
  classifyActivityPhase,
  formatActivityAge,
  readRunActivity,
  trackRunActivity,
} from "../../src/agent/activity.ts";
import type { RunActivity } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { elapsedTime, narrowDuration } from "../../src/agent/run-state.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { ChildWatchdog } from "../../src/agent/watchdog.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, text, textAt } from "../support/assertions.ts";
import { nativeSdkRoot } from "../support/native-sdk.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { ObservedChild } from "../support/observation-child.ts";

nodeTest(
  "run durations carry overflow and elapsed time drops seconds from one hour onward",
  (t) => {
    assert.equal(narrowDuration(0, 4, 61), "5m 1s");
    assert.equal(narrowDuration(0, 59, 62), "1h 2s");
    assert.equal(narrowDuration(0, 0, Infinity), "0s");
    const now = 1_798_045_504_999;
    t.mock.timers.enable({ apis: ["Date"], now });
    assert.equal(elapsedTime(now - 304_999, "running", undefined), "5m 4s");
    assert.equal(elapsedTime(now - 62_999, "running", undefined), "1m 2s");
    assert.equal(elapsedTime(now - 3_599_999, "running", undefined), "59m 59s");
    assert.equal(elapsedTime(now - 3_659_999, "running", undefined), "1h");
    assert.equal(elapsedTime(now - 7_501_999, "running", undefined), "2h 5m");
  },
);

nodeTest("activity ages keep seconds below one hour and show the current phase first", () => {
  assert.equal(formatActivityAge(1, 0), "0s");
  assert.equal(formatActivityAge(NaN, 0), "0s");
  assert.equal(formatActivityAge(0, Infinity), "0s");
  assert.equal(formatActivityAge(0, 999), "0s");
  assert.equal(formatActivityAge(0, 48_999), "48s");
  assert.equal(formatActivityAge(0, 300_000), "5m");
  assert.equal(formatActivityAge(0, 3_899_000), "1h 4m");
  assert.equal(formatActivityAge(0, 7_200_000), "2h");
  const activity: RunActivity = { phase: "responding", since: 3000, tools: [], recentTools: [] };
  assert.equal(activitySummary(activity, 75_000), "waiting for model 1m 12s");
  assert.equal(activityLabel({ ...activity, phase: "calling" }, 75_000), "calling tool 1m 12s");
  assert.equal(activityLabel({ ...activity, phase: "tool" }, 75_000), "tool 1m 12s");
  const streaming = fauxAssistantMessage([fauxThinking("plan")]);
  assert.equal(
    classifyActivityPhase({
      runningTools: 1,
      streaming,
      compacting: true,
      retrying: true,
      busy: true,
    }),
    "tool",
  );
  assert.equal(
    classifyActivityPhase({
      runningTools: 0,
      streaming,
      compacting: true,
      retrying: true,
      busy: true,
    }),
    "thinking",
  );
  assert.equal(
    classifyActivityPhase({
      runningTools: 0,
      streaming: undefined,
      compacting: true,
      retrying: true,
      busy: true,
    }),
    "compacting",
  );
  assert.equal(
    classifyActivityPhase({
      runningTools: 0,
      streaming: undefined,
      compacting: false,
      retrying: true,
      busy: true,
    }),
    "retrying",
  );
  assert.equal(
    classifyActivityPhase({
      runningTools: 0,
      streaming: undefined,
      compacting: false,
      retrying: false,
      busy: false,
    }),
    "idle",
  );
  assert.equal(
    activitySummary(
      {
        ...activity,
        phase: "thinking",
        lastTurnAt: 0,
        recentTools: [
          { name: "read", ok: true, at: 0 },
          { name: "grep", ok: true, at: 1 },
          { name: "bash", ok: false, at: 2 },
        ],
      },
      75_000,
    ),
    "thinking 1m 12s; last turn 1m 15s ago; recent tools: read (ok), grep (ok), bash (err)",
  );
});

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "activity-"));
  t.after(() => fs.rmSync(base, { force: true, recursive: true }));
  const launch = usageLaunch(path.join(base, "child.jsonl"));
  const dir = runDirectory(base, launch.id);
  return { base, launch, dir, file: path.join(dir, "activity.json") };
}

nodeTest(
  "native streaming publishes once per phase, counts parallel calls and ignores nested tools",
  async (t) => {
    const { base, launch, file } = fixture(t);
    const names = ["first", "second", "third", "fourth"];
    const native = await createNativeSessionFixture({
      agentDir: base,
      cwd: base,
      configure(pi) {
        for (const name of [...names, "nested"]) {
          pi.registerTool({
            name,
            label: name,
            description: name,
            parameters: obj({}),
            async execute(_id, _args, _signal, _update, ctx) {
              await yieldTurn();
              if (name === "fourth") {
                await ctx.executeTool("nested", {});
                throw new Error("Failed after nested call");
              }
              return { content: [{ type: "text", text: name }], details: undefined };
            },
          });
        }
      },
    });
    t.after(native.dispose);
    const { session, faux } = native;
    const tracker = trackRunActivity(base, launch, session);
    const snapshot = () => {
      const value = readRunActivity(base, launch, "running");
      assert.ok(value);
      return value;
    };
    assert.equal(snapshot().phase, "working");
    const phases: string[] = [];
    const ended: string[] = [];
    const nested: RunActivity[] = [];
    let previous: bigint | undefined;
    let updates = 0;
    let parallel: RunActivity | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update" || event.type === "message_start") {
        if (event.message.role === "assistant") {
          updates++;
          // Each atomic publication replaces the file, even for otherwise identical snapshots.
          const inode = fs.statSync(file, { bigint: true }).ino;
          if (event.type === "message_start" || inode !== previous) {
            phases.push(snapshot().phase);
            previous = inode;
          }
        }
      } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        if (event.parentToolCallId !== undefined) {
          nested.push(snapshot());
        } else if (event.type === "tool_execution_start") {
          parallel = snapshot();
        } else {
          ended.push(event.toolName);
        }
      }
    });
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("Consider the task."),
          fauxText("Starting tools."),
          ...names.map((name) => fauxToolCall(name, {})),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Finished."),
    ]);
    await session.prompt("Run parallel tools");
    unsubscribe();
    assert.deepEqual(phases, [
      "responding",
      "thinking",
      "writing",
      "calling",
      "responding",
      "writing",
    ]);
    assert.ok(updates > phases.length);
    assert.ok(parallel);
    assert.deepEqual(parallel.tools, ["first", "second", "third"]);
    assert.equal(parallel.running, 4);
    assert.equal(activityLabel(parallel, parallel.since + 45_000), "tool: first, second (+2) 45s");
    assert.equal(nested.length, 2);
    assert.deepEqual(nested[0]?.tools, ["fourth"]);
    assert.deepEqual(nested[0], nested[1]);
    const final = snapshot();
    assert.equal(final.phase, "working");
    assert.ok(final.lastTurnAt !== undefined && final.lastTurnAt >= parallel.since);
    assert.deepEqual(final.tools, []);
    assert.deepEqual(
      final.recentTools.map(({ name }) => name),
      ended.slice(-3),
    );
    assert.deepEqual(
      final.recentTools.map(({ ok }) => ok),
      [true, true, false],
    );
    tracker.close();
    assert.equal(fs.existsSync(file), false);
  },
);

nodeTest(
  "inspection ignores damaged or stale activity and only advertises available output or a result",
  (t) => {
    const { base, launch, dir, file } = fixture(t);
    const output = path.join(dir, "output.txt");
    write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: launch.id });
    const inspect = () => textAt(renderInspection(base, launch).content);
    write(file, { phase: "unknown", tools: [], since: 0, recentTools: [] });
    assert.doesNotMatch(inspect(), /Activity:|Output file:/u);
    write(file, { phase: "thinking", since: Date.now(), tools: [], recentTools: [] });
    const running = renderInspection(base, launch);
    assert.equal(record(running.details)["outputFile"], output);
    assert.match(textAt(running.content), /Activity: thinking \d+s\./u);
    assert.doesNotMatch(textAt(running.content), /Output file:/u);
    const offsetRunning = textAt(renderInspection(base, launch, undefined, { offset: 10 }).content);
    assert.match(offsetRunning, /Activity: thinking \d+s\./u);
    assert.doesNotMatch(offsetRunning, /Output file:|output\.txt/u);
    fs.writeFileSync(output, "ready");
    assert.ok(inspect().includes(`Output file: ${output}`));
    fs.rmSync(output);
    write(path.join(dir, "result.json"), {
      owner: launch.owner,
      id: launch.id,
      status: "completed",
      endedAt: Date.now(),
    });
    const settled = inspect();
    assert.doesNotMatch(settled, /Activity:/u);
    assert.ok(settled.includes(`Output file: ${output}`));
  },
);

nodeTest(
  "a live actor exposes its held outer tool to inspection and check-ins until completion",
  async (t) => {
    const child = await ObservedChild.start({
      sdk: process.env["PI_FORK_DIR"] ?? nativeSdkRoot(),
      prompt: "OBS_NESTED",
      gates: ["nested"],
    });
    t.after(async () => {
      try {
        await child.stop();
      } finally {
        child.cleanup();
      }
    });
    const { base, launch, directory } = child;
    const parent = await createNativeSessionFixture({ agentDir: base, cwd: launch.cwd });
    t.after(parent.dispose);
    const send = t.mock.method(parent.pi, "sendMessage");
    parent.faux.setResponses([fauxAssistantMessage("Checked.")]);
    const watchdog = new ChildWatchdog(
      () => assert.fail("Unexpected scan"),
      new BackgroundReporter(() => parent.context),
    );
    t.after(() => watchdog.close());
    child.run();
    await child.gate("nested");
    const activity = readRunActivity(base, launch, "running");
    assert.equal(activity?.phase, "tool");
    assert.deepEqual(activity.tools, ["obs_parent"]);
    const inspection = textAt(renderInspection(base, launch).content);
    assert.match(inspection, /Usage: .+\nActivity: tool: obs_parent \d+s\./u);
    assert.doesNotMatch(inspection, /Output file:/u);
    watchdog.sync([launch], activity.since, false);
    watchdog.deliver(parent.pi, base, [launch], activity.since + 45_000);
    assert.match(text(send.mock.calls[0]?.arguments[0].content), /tool: obs_parent 45s/u);
    await parent.session.waitForIdle();
    child.release("nested");
    assert.equal((await child.result()).status, "completed");
    assert.equal(fs.existsSync(path.join(directory, "activity.json")), false);
    const settled = textAt(renderInspection(base, launch).content);
    assert.doesNotMatch(settled, /Activity:/u);
    assert.match(settled, /Output file: .*output\.txt/u);
  },
);
