import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  getBrokerRuntimeDir,
  prepareBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import {
  BROKER_TRANSITION_NAME,
  readBrokerTransition,
} from "../../src/pi-intercom/broker/transition.ts";
import { brokerSpawnLockPath } from "../../src/pi-intercom/broker/upgrade.ts";
import { REMOTE_CLI_MODEL } from "../../src/pi-intercom/remote-metadata.ts";
import { json, numberValue } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  entry,
  pidPath,
  preloadFlags,
  runNode,
  startBroker,
} from "../support/pi-intercom-broker.ts";
import { connectPeer, connectRawPeer } from "../support/pi-intercom-broker-harness.ts";
import {
  beforeBrokerFrame,
  brokerGate,
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

async function crash(pid: number) {
  process.kill(pid, "SIGKILL");
  await waitFor(() => readBrokerOwner(pidPath()).kind === "absent", "broker process exited");
}

const observerSession = { cwd: "/fixture", model: REMOTE_CLI_MODEL };

for (const cold of [false, true]) {
  await test(`an aborted chained upgrade preserves the ${cold ? "cold" : "known"} recovery marker`, async (t) => {
    isolateUpgrade(t);
    const prior = await startBroker(t, release(t, "0.52.80"));
    const priorExited = once(prior, "exit");
    await connectRawPeer(t, {
      register: { requestedId: "legacy-peer", session: { cwd: "/fixture", model: "fixture" } },
    });
    const { stdout } = await runNode(process.execPath, [entry, "--upgrade"], { timeout: 8_000 });
    const receipt = json(stdout);
    assert.equal(receipt["status"], "upgraded");
    const successor = numberValue(receipt["pid"]);
    stopReplacement(t, successor);
    assert.deepEqual(await priorExited, [0, null]);
    await waitFor(() => !existsSync(brokerSpawnLockPath()), "first upgrade released its claim");

    const original = readBrokerTransition();
    assert.ok(original !== undefined && original.until > Date.now());
    assert.equal(original.pid, successor);
    let incumbent = successor;
    if (cold) {
      await crash(successor);
      const restarted = await startBroker(t);
      assert.ok(restarted.pid !== undefined);
      incumbent = restarted.pid;
    }
    const observer = await connectPeer(t, observerSession);
    assert.deepEqual((await observer.discoverSessions()).recovery, {
      until: original.until,
      ...(cold ? {} : { reconnecting: 1 }),
    });

    const gate = brokerGate(t, "second candidate prepared");
    const beforeCommit = beforeBrokerFrame(
      "ready_to_commit",
      `${gate.pause}; this.destroy(); return false;`,
    );
    const candidate = runNode(
      process.execPath,
      [
        ...preloadFlags(`import fs from 'node:fs'; ${beforeCommit}`),
        release(t, "99.0.0"),
        "--replace-pid",
        String(incumbent),
      ],
      { timeout: 8_000 },
    );
    const failed = assert.rejects(candidate, /Broker closed before committing upgrade/u);
    try {
      await gate.reached();
      const staged = readBrokerTransition();
      assert.ok(staged !== undefined && staged.until > original.until);
      assert.equal(staged.pid, candidate.child.pid);
    } finally {
      gate.resume();
      await failed;
    }
    await observer.discoverSessions(); // The old owner has rolled back and resumed reads.
    assert.deepEqual(readBrokerTransition(), original);

    await crash(incumbent);
    await startBroker(t);
    const recovered = await connectPeer(t, observerSession);
    assert.deepEqual((await recovered.discoverSessions()).recovery, { until: original.until });
  });
}

await test("a cold incumbent retires its inherited marker at the original deadline", async (t) => {
  isolateUpgrade(t);
  prepareBrokerSocketPath();
  const marker = join(getBrokerRuntimeDir(), BROKER_TRANSITION_NAME);
  const until = Date.now() + 2_000;
  writeFileSync(marker, `${until}\n${process.pid}\n`);

  await startBroker(t);
  const observer = await connectPeer(t, observerSession);
  assert.deepEqual((await observer.discoverSessions()).recovery, { until });
  await waitFor(() => !existsSync(marker), "inherited marker expired");
  assert.ok(Date.now() >= until);
  assert.equal((await observer.discoverSessions()).recovery, undefined);
});
