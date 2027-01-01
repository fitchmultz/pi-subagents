import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { nativePeerId, resolveSessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import { assertDefined, json, numberValue, record } from "../support/assertions.ts";
import {
  createNativeIntercomReplay,
  executeIntercom,
  gate,
} from "../support/native-intercom-replay.ts";
import { waitFor } from "../support/native-readiness.ts";
import { runNode } from "../support/pi-intercom-broker.ts";
import { connectPeer } from "../support/pi-intercom-broker-harness.ts";
import {
  currentVersion,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

const replay = await createNativeIntercomReplay({ detachedBroker: true });

nodeTest(
  "a warm-promoted native lead stays exported and can still change and withdraw",
  async (t) => {
    const cwd = path.join(replay.root, "warm-lead");
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "tracked.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "tracked.ts"]);
    const finish = gate(t);
    const lead = await replay.makeSession(t, "active-lead", { cwd });
    const leadId = nativePeerId(lead.session.sessionManager.getSessionId());
    lead.faux.setResponses([
      async () => {
        await finish.promise;
        return replay.fauxAssistantMessage("Done.");
      },
    ]);
    const work = lead.session.prompt("Fix REQ-234 by editing tracked.ts.");
    void work.catch(() => undefined);
    await waitFor(() => lead.faux.state.callCount === 1, "native lead active");
    await executeIntercom(lead, { action: "claim", message: "BASE-123 current work" });

    const observerId = "warm-witness";
    const witness = await connectPeer(
      t,
      { ...(await resolveSessionGitContext(cwd)), model: "fixture", incarnation: "witness" },
      { requestedId: observerId },
    );
    let disconnects = 0;
    witness.on("disconnected", () => disconnects++);
    witness.updatePresence({ leadPaths: [] });
    await waitFor(async () => {
      const local = (await witness.projectLeads(true))?.find(({ id }) => id === leadId);
      return (
        local !== undefined &&
        "leadPaths" in local &&
        Array.isArray(local.leadPaths) &&
        local.leadPaths.includes("tracked.ts")
      );
    }, "active native lead's verified path");
    const remoteSession = { cwd: replay.root, model: "remote-cli" };
    const beforeReader = await connectPeer(t, remoteSession);
    const before = (await beforeReader.projectLeads(true))?.find(({ id }) => id === leadId);
    assertDefined(before);
    assert.doesNotMatch(JSON.stringify(before), /tracked\.ts|current work/);
    await beforeReader.disconnect();
    let notifications = 0;
    witness.on("project_changed", () => notifications++);

    const oldExit = once(replay.broker, "exit");
    const commit = "f".repeat(40);
    const candidate = release(t, currentVersion, commit);
    const receipt = json((await runNode(process.execPath, [candidate, "--upgrade"])).stdout);
    assert.equal(receipt["status"], "upgraded");
    stopReplacement(t, numberValue(receipt["pid"]));
    assert.deepEqual(await oldExit, [0, null]);
    await waitFor(
      () => witness.brokerCommit === commit,
      "witness on successor with original client",
    );
    assert.equal(witness.sessionId, observerId);
    assert.equal(disconnects, 0);

    const reader = await connectPeer(t, remoteSession);
    const after = await reader.projectLeads(true);
    assert.deepEqual(
      after?.find(({ id }) => id === leadId),
      before,
    );
    const local = (await witness.projectLeads(true))?.find(({ id }) => id === leadId);
    assert.deepEqual(record(local)["leadPaths"], ["tracked.ts"]);
    assert.equal(
      notifications,
      1,
      "promotion invalidates once without republishing unchanged work",
    );

    await executeIntercom(lead, { action: "claim", message: "NEXT-456 updated work" });
    const nextHint = hash("sha256", "NEXT-456", "hex");
    await waitFor(async () => {
      const rows = await reader.projectLeads(true);
      return rows !== undefined && JSON.stringify(rows).includes(nextHint);
    }, "successor export reflects the updated claim");
    finish.resolve();
    await work;
    await waitFor(async () => {
      const rows = await reader.projectLeads(true);
      return rows !== undefined && !rows.some(({ id }) => id === leadId);
    }, "native turn exit withdraws the transferred lead");
  },
);
