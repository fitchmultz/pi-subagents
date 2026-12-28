import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { test as nodeTest } from "node:test";
import { compile, int, obj } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import {
  repo,
  sdk,
  seed,
  nativeRoot,
  run,
  until,
  dead,
  cleanup,
} from "../support/single-agent-runtime.ts";
import { killActorLeavingNativeShell } from "../support/actor-death.ts";

const shellFamilyValidator = compile(obj({ pid: int(), descendant: int() }, { open: true }));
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
      const root = await nativeRoot("sa-shutdown-stale-");
      try {
        const stderr = run(root, phase);
        assert.deepEqual(
          stderr.split("\n").filter((line) => line.startsWith("Child shutdown")),
          Array.from(
            { length: diagnostics },
            () =>
              `Child shutdown ${seed(root).runId}: Cannot verify actor process identity; no signal sent.`,
          ),
          stderr,
        );
      } finally {
        await cleanup(root);
      }
    },
  );
}
nodeTest(
  "single-agent actor SIGKILL retains native shell ownership for cold Stop and same-run continuation retry without replay, bystander signals or blocking on another user's proven-reused PID",
  { timeout: 60000 },
  async (t) => {
    const root = await nativeRoot("sa-orphan-");
    try {
      run(root, "bash-seed-paused", true);
      const saved = seed(root);
      await killActorLeavingNativeShell(saved.childPid);
      await until(() => dead(saved.childPid), "actual actor SIGKILL completes");
      for (const line of run(root, "cold-actor-stop").split("\n")) {
        if (line.startsWith("Skipped permission-denied")) {
          t.diagnostic(line);
        }
      }
    } finally {
      await cleanup(root);
    }
  },
);
nodeTest(
  "single-agent cold Stop verifies birth and stops an OS-suspended actor and descendants without fabricated exit",
  { timeout: 60000 },
  async () => {
    const root = await nativeRoot("sa-stop-");
    try {
      run(root, "bash-seed-paused", true);
      run(root, "cold-stop");
    } finally {
      await cleanup(root);
    }
  },
);
for (const [death, phase] of [
  ["SIGKILL", "bash-seed"],
  ["SIGKILL with reused attachment PID", "bash-parent-reuse"],
] as const) {
  nodeTest(
    `single-agent parent ${death} stops native shell work and cold continuation reuses the interrupted child conversation`,
    { timeout: 60000 },
    async () => {
      const root = await nativeRoot("sa-parent-exit-");
      try {
        if (phase === "bash-parent-reuse") {
          const child = spawn(
            process.execPath,
            [path.join(repo, "test/fixtures/single-agent-parent.mjs"), root, repo, sdk, phase],
            { cwd: repo, detached: true, stdio: "inherit", timeout: 35000 },
          );
          const exitSignal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (_code, signal) => resolve(signal));
          });
          assert.equal(exitSignal, "SIGKILL");
        } else {
          run(root, phase, true);
        }
        const saved = seed(root);
        const family: unknown = JSON.parse(
          fs.readFileSync(path.join(root, "shell-family.json"), "utf8"),
        );
        assertValid(shellFamilyValidator, family);
        await until(
          () => [saved.childPid, family.pid, family.descendant].every(dead),
          "actor and native shell descendants terminate without any request to the dead parent",
        );
        if (saved.bystanderPid !== undefined) {
          const beat = path.join(root, "parent-bystander-heartbeat");
          const size = fs.statSync(beat).size;
          await until(
            () => fs.statSync(beat).size > size,
            "the reused parent PID survives the actor's actual shutdown",
          );
          process.kill(saved.bystanderPid, 0);
        }
        run(root, "resume-stopped-bash");
      } finally {
        try {
          if (fs.existsSync(path.join(root, "seed.json"))) {
            const pid = seed(root).bystanderPid;
            if (pid !== undefined && !dead(pid)) {
              process.kill(pid, "SIGKILL");
            }
          }
        } finally {
          await cleanup(root);
        }
      }
    },
  );
}
