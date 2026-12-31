import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { test as nodeTest } from "node:test";
import { isSpawnClaimActive } from "../../src/pi-intercom/broker/spawn-claim.ts";
import {
  brokerSpawnLockPath,
  readClaimOrderedOwner,
} from "../../src/pi-intercom/broker/upgrade.ts";
import { text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, pidPath } from "../support/pi-intercom-broker.ts";

nodeTest(
  "a candidate reaped during ownership lookup stays absent after its claim lapses",
  async (t) => {
    isolatedAgent(t);
    const file = pidPath();
    const claim = brokerSpawnLockPath();
    const child = fork(new URL("../fixtures/broker-birth-owner.ts", import.meta.url), [claim], {
      detached: true,
      execArgv: [],
    });
    const exited = once(child, "exit");
    deferCleanup(t, async () => {
      if (child.connected) {
        child.disconnect();
      }
      await exited;
    });
    const payload: readonly unknown[] = await once(child, "message");
    writeFileSync(file, text(payload[0]));
    const before = await readClaimOrderedOwner();
    assert.ok(before.claiming && before.owner.kind === "live" && before.owner.pid === child.pid);

    // Keep the parent on this turn until the OS sees the exit. Yielding earlier
    // would let libuv reap the candidate before the ownership lookup even starts.
    assert.ok(child.kill("SIGTERM"));
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + 5000;
    while (isSpawnClaimActive(claim)) {
      assert.ok(performance.now() < deadline, "candidate claim did not lapse");
      Atomics.wait(pause, 0, 0, 5);
    }
    assert.deepEqual(await readClaimOrderedOwner(), { claiming: false, owner: { kind: "absent" } });
  },
);
