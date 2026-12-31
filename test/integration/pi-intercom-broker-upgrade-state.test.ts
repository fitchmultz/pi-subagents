import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { ensureBrokerReady } from "../../src/pi-intercom/broker/spawn.ts";
import { json, numberValue } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  entry,
  pidPath,
  preloadFlags,
  runNode,
  startBroker,
} from "../support/pi-intercom-broker.ts";
import {
  currentVersion,
  holdCandidate,
  isolateUpgrade,
  parkedPair,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

nodeTest("zombie incumbent death after snapshot preserves parked mail", async (t) => {
  isolateUpgrade(t);
  // Forward the broker's own readiness signal and let the parent reap it even
  // when setup fails before we can stop the parent and kill the incumbent.
  const parent = await startBroker(t, release(t, "0.52.80"), [
    "--input-type=module",
    "-e",
    `import { spawn } from "node:child_process";
     const child = spawn(process.execPath, [process.argv[1]], { detached: true, stdio: "inherit" });
     process.on("SIGTERM", () => child.kill("SIGKILL"));`,
  ]);
  const oldPid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  assert.ok(oldPid > 0);
  const peers = await parkedPair(t);
  const mail = await peers.queue();
  const candidate = await holdCandidate(t, entry, { pid: oldPid });
  deferCleanup(t, () => {
    parent.kill("SIGCONT");
  });
  parent.kill("SIGSTOP");
  process.kill(oldPid, "SIGKILL");
  await waitFor(() => isChildProcessZombie(oldPid), "incumbent became a zombie");
  candidate.resume();
  await waitFor(
    () => Number.parseInt(readFileSync(pidPath(), "utf8"), 10) === candidate.child.pid,
    "candidate published after zombie incumbent exit",
  );
  await peers.resume(mail);
});

nodeTest(
  "explicit same-version upgrade carries mail and cannot be undone by older launchers",
  async (t) => {
    isolateUpgrade(t);
    const incumbent = release(t, currentVersion);
    const old = await startBroker(t, incumbent);
    const exited = once(old, "exit");
    const peers = await parkedPair(t);
    const mail = await peers.queue();

    // A running commitless broker must report its original build after the install changes.
    const marker = path.resolve(path.dirname(incumbent), "../../../.git-commit");
    const commit = "b".repeat(40);
    writeFileSync(marker, `${commit}\n`);
    const candidate = release(t, currentVersion, commit);
    const root = realpathSync(path.resolve(path.dirname(candidate), "../../.."));
    const upgrade = async (script: string) =>
      json((await runNode(process.execPath, [script, "--upgrade"])).stdout);
    const receipt = await upgrade(candidate);
    const pid = numberValue(receipt["pid"]);
    stopReplacement(t, pid);
    assert.notEqual(pid, old.pid);
    assert.deepEqual(await exited, [0, null]);
    const build = { previousVersion: currentVersion, version: currentVersion, commit, root, pid };
    assert.deepEqual(receipt, { status: "upgraded", ...build });
    await peers.reconnectMain();
    await peers.resume(mail);

    // An automatic call, a matching Git build, an npm build, and a lower version
    // must all leave the new owner in place.
    assert.equal(await ensureBrokerReady(process.execPath, []), false);
    rmSync(marker);
    const current = { status: "up-to-date", ...build };
    assert.deepEqual(await upgrade(candidate), current);
    assert.deepEqual(await upgrade(incumbent), current);
    assert.deepEqual(await upgrade(release(t, "0.52.80", "c".repeat(40))), current);
  },
);

nodeTest(
  "in-place upgrade preserves orphaned parked-child TTL and schedules its sweep",
  async (t) => {
    isolateUpgrade(t);
    const skew = 11 * 60_000;
    await startBroker(
      t,
      release(t, "0.52.80"),
      preloadFlags(`const realNow = Date.now; Date.now = () => realNow() - ${skew};`),
    );
    const main = new IntercomClient();
    const child = new IntercomClient();
    const observer = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([main.disconnect(), child.disconnect(), observer.disconnect()]);
    });
    for (const client of [main, child, observer]) {
      client.on("error", () => undefined);
    }
    const root = "orphan-upgrade-root";
    const base = { cwd: process.cwd(), model: "fixture", rootSessionId: root };
    await main.connect({ ...base, name: "orphan-main" }, root);
    await observer.connect(
      { ...base, name: "observer-child", parentSessionId: root },
      "observer-child",
    );
    await child.connect({ ...base, name: "orphan-child", parentSessionId: root }, "orphan-child");
    assert.equal(await child.park(), true);
    await child.disconnect();
    const mainLeft = once(observer, "session_left");
    await main.disconnect();
    assert.deepEqual(await mainLeft, [root]);
    assert.ok((await observer.listSessions()).some((session) => session.id === "orphan-child"));
    assert.equal(await ensureBrokerReady(process.execPath, []), true);
    const replacementPid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
    stopReplacement(t, replacementPid);
    const returned = new IntercomClient();
    deferCleanup(t, () => returned.disconnect());
    returned.on("error", () => undefined);
    await returned.connect(
      { ...base, name: "returned-child", parentSessionId: root },
      "returned-child",
    );
    const ids = (await returned.listSessions()).map((session) => session.id);
    assert.equal(ids.includes("orphan-child"), false);
  },
);

nodeTest("a socket registering on the frozen listener is redirected at commit", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const candidate = await holdCandidate(t, entry, old);
  const socket = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    socket.destroy();
  });
  await once(socket, "connect");
  const reply = Promise.withResolvers<unknown>();
  socket.on("data", createMessageReader(reply.resolve, reply.reject));
  socket.once("close", () => reply.reject(new Error("Closed before redirect")));
  writeMessage(socket, { type: "register", session: { cwd: process.cwd(), model: "frozen" } });
  candidate.resume();
  assert.deepEqual(await reply.promise, { type: "reconnect" });
  const client = new IntercomClient();
  try {
    await client.connect({ cwd: process.cwd(), model: "redirected" });
    assert.equal(client.brokerVersion, currentVersion);
  } finally {
    await client.disconnect();
  }
});
