import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { killActorLeavingNativeShell } from "../support/actor-death.ts";
import {
  dead,
  nativeFixture,
  runNativePhase,
  seed,
  until,
} from "../support/single-agent-runtime.ts";

for (const phase of ["custom-bash", "bash-before-registration"]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}
for (const [phase, diagnostics] of [
  ["bash-shutdown-stale", 1],
  ["bash-shutdown-stale-exited", 1],
  // Darwin's unzoned legacy births cannot be compared across zones; Linux identities are zone-free.
  ["bash-shutdown-timezone", process.platform === "linux" ? 0 : 2],
] as const) {
  nodeTest(
    `single-agent ${phase} parent shutdown stops verified owners, spares reused PIDs and reports only true ambiguity`,
    { timeout: 60000 },
    async () => {
      await using fixture = await nativeFixture();
      const stderr = fixture.run(phase);
      assert.deepEqual(
        stderr.split("\n").filter((line) => line.startsWith("Child shutdown")),
        Array.from(
          { length: diagnostics },
          () =>
            `Child shutdown ${seed(fixture.root).runId}: Cannot verify actor process identity; no signal sent.`,
        ),
        stderr,
      );
    },
  );
}
nodeTest(
  "single-agent actor SIGKILL retains native shell ownership for cold Stop and same-run continuation retry without replay, bystander signals or blocking on another user's proven-reused PID",
  { timeout: 60000 },
  async (t) => {
    await using fixture = await nativeFixture();
    fixture.run("bash-seed-paused", true);
    const saved = seed(fixture.root);
    await killActorLeavingNativeShell(saved.childPid);
    await until(() => dead(saved.childPid), "actual actor SIGKILL completes");
    for (const line of fixture.run("cold-actor-stop").split("\n")) {
      if (line.startsWith("Skipped permission-denied")) {
        t.diagnostic(line);
      }
    }
  },
);
nodeTest(
  "single-agent cold Stop verifies birth and stops an OS-suspended actor and descendants without fabricated exit",
  { timeout: 60000 },
  async () => {
    await using fixture = await nativeFixture();
    fixture.run("bash-seed-paused", true);
    fixture.run("cold-stop");
  },
);
