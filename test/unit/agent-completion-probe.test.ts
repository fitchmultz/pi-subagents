import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { it as nodeIt } from "node:test";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";

nodeIt("completion probing pauses while idle and resumes when work returns", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let probes = 0;
  const schedule = new CompletionSchedule(
    () => undefined,
    () => {
      probes += 1;
    },
  );
  schedule.probeIn(1000);
  t.mock.timers.tick(2500);
  assert.equal(probes, 2);
  schedule.stopProbe();
  t.mock.timers.tick(60_000);
  assert.equal(probes, 2, "stopped probe must not fire idle interval ticks");
  schedule.probeIn(1000);
  t.mock.timers.tick(1000);
  assert.equal(probes, 3, "probe re-arms when active work resumes");
  schedule.cancel();
  t.mock.timers.reset();
});
