import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  renameSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { exec, start, stop, parseCredential, bridgeApi } from "../support/intercom-bridge.ts";
import { json, numberValue, readJson, record, records, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { connectRawPeer, trackSettlement } from "../support/pi-intercom-broker-harness.ts";
import {
  envelope,
  firstMessage,
  repo,
  nextMessage,
} from "../support/intercom-bridge-integration.ts";

nodeTest(
  "warm broker upgrade transfers parked mail and preserves a pending bridge inbox",
  { timeout: 20000 },
  async (t) => {
    const root = mkdtempSync("/tmp/pib-upgrade-");
    const env = { ...process.env };
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = async (...args: string[]) =>
      json((await exec(process.execPath, args, { env })).stdout);
    const entry = "src/pi-intercom/broker/broker.ts";
    const manifest = record(readJson(join(repo, "package.json")));
    const version = text(manifest["version"]);
    assert.deepEqual(await run(entry, "--upgrade"), { status: "not-running", version });
    const keys = join(root, "keys");
    const credential = parseCredential(
      await run(
        join(repo, "scripts/intercom-bridge-credentials.mjs"),
        "init",
        keys,
        "--port",
        "0",
        "--cwd",
        root,
      ),
    );
    const staged = join(root, "package");
    cpSync(join(repo, "src"), join(staged, "src"), { recursive: true });
    writeFileSync(
      join(staged, "package.json"),
      JSON.stringify({ ...manifest, version: "0.52.80" }),
    );
    symlinkSync(join(repo, "node_modules"), join(staged, "node_modules"));
    const old = spawn(process.execPath, [join(staged, entry)], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(old, "exit");
    t.after(async () => {
      await stop(old);
    });
    await once(old.stdout, "data");
    const bridge = start(
      "test/fixtures/intercom-bridge-inbox.ts",
      ["--config", join(keys, "config.json")],
      env,
    );
    t.after(async () => {
      await stop(bridge.child);
    });
    const { api } = await bridgeApi(bridge, credential);
    const remoteId = text((await api("register", {})).body["sessionId"]);
    const main = new IntercomClient();
    const child = new IntercomClient();
    t.after(async () => {
      await Promise.all([main.disconnect(), child.disconnect()]);
    });
    const registration = { cwd: root, model: "fixture", rootSessionId: "main-upgrade" };
    const childRegistration = { ...registration, parentSessionId: "main-upgrade" };
    await main.connect(registration, "main-upgrade");
    assert.equal(main.brokerVersion, "0.52.80");
    const legacyRegistration = {
      session: { cwd: root, model: "fixture" },
      requestedId: "legacy-upgrade",
    };
    const legacy = await connectRawPeer(t, { register: legacyRegistration });
    assert.equal(legacy.registered?.["sessionId"], "legacy-upgrade");
    // A custom launcher attaches to the old broker without initiating the rollout.
    const agy = new AgyPeer(
      "conv-upgrade",
      { ...loadConfig(), brokerCommand: "node" },
      { cwd: root },
    );
    t.after(() => agy.close());
    await agy.ensureConnected();
    await child.connect(childRegistration, "child-upgrade");
    assert.equal(await child.park(), true);
    await child.disconnect();
    const retained = await main.send("child-upgrade", { text: "resume after upgrade" });
    assert.equal(retained.queued, true);
    // The aggregate cannot fit in a single handoff frame.
    const large = "q".repeat(570000);
    const queued = [];
    for (let i = 0; i < 2; i++) {
      const result = await main.send("child-upgrade", { text: large });
      assert.equal(result.queued, true);
      queued.push(result.id);
    }
    const inbox = api("inbox?waitMs=5000");
    const inboxState = trackSettlement(inbox);
    await bridge.wait(/"event":"fixture_inbox"/);
    const pidPath = join(text(env["PI_INTERCOM_RUNTIME_DIR"]), "broker.pid");
    let upgradedPid: number | undefined;
    const warmEvents: string[] = [];
    const wakes: string[] = [];
    main.on("reconnect", () => warmEvents.push("reconnect"));
    main.on("disconnected", () => warmEvents.push("disconnected"));
    main.on("wake", (id: string) => wakes.push(id));
    const legacyReturned = (async () => {
      assert.deepEqual(await legacy.nextFrame(), { type: "reconnect" });
      const since = performance.now();
      const returned = await connectRawPeer(t, { register: legacyRegistration });
      assert.equal(returned.registered?.["sessionId"], "legacy-upgrade");
      assert.equal(returned.registered["brokerVersion"], version);
      assert.ok(performance.now() - since < 800, "successor accepts prompt legacy re-registration");
    })();
    const upgradeRun = run(entry, "--upgrade");
    t.after(async () => {
      try {
        const result = await upgradeRun;
        if (typeof result["pid"] === "number") {
          upgradedPid = result["pid"];
        }
      } catch {
        // Still clean up any replacement broker started before the failure.
      }
      if (upgradedPid === undefined && existsSync(pidPath)) {
        const parsed = Number.parseInt(readFileSync(pidPath, "utf8"), 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed !== old.pid) {
          upgradedPid = parsed;
        }
      }
      if (upgradedPid === undefined) {
        return;
      }
      const targetPid = upgradedPid;
      try {
        process.kill(targetPid, "SIGTERM");
      } catch {
        return;
      }
      await waitFor(() => {
        try {
          process.kill(targetPid, 0);
          return false;
        } catch {
          return !existsSync(pidPath);
        }
      }, "upgraded broker shutdown");
    });
    const [receipt] = await Promise.all([upgradeRun, legacyReturned]);
    assert.deepEqual(await exited, [0, null]);
    await waitFor(() => main.brokerVersion === version, "native main warm promotion");
    assert.equal(main.isConnected(), true);
    assert.equal(main.sessionId, "main-upgrade");
    assert.equal(inboxState.settled(), false, "the original bridge inbox is still waiting");
    const sent = await main.send(
      { to: remoteId, exact: true },
      { text: "new broker to same inbox" },
    );
    assert.equal(sent.delivered, true);
    const delivered = await inbox;
    assert.equal(delivered.status, 200);
    assert.equal(firstMessage(delivered.body).message.id, sent.id);
    const live = await main.listSessions();
    assert.ok(live.some((row) => row.id === agy.peerId));
    assert.ok(live.some((row) => row.id === "legacy-upgrade"));
    assert.deepEqual(wakes, ["child-upgrade"]);
    const pid = numberValue(receipt["pid"]);
    upgradedPid = pid;
    const build = {
      version,
      pid,
      root: repo,
      ...(main.brokerCommit === undefined ? {} : { commit: main.brokerCommit }),
    };
    assert.deepEqual(receipt, { status: "upgraded", previousVersion: "0.52.80", ...build });
    assert.equal(Number.parseInt(readFileSync(pidPath, "utf8"), 10), pid);
    for (const endpoint of [pidPath, getBrokerSocketPath()]) {
      assert.equal(statSync(endpoint).mode & 0o777, 0o600);
    }
    const current = { status: "up-to-date", previousVersion: version, ...build };
    assert.deepEqual(await run(entry, "--upgrade"), current);
    assert.deepEqual(await run(join(staged, entry), "--upgrade"), current);
    assert.equal(main.sessionId, "main-upgrade");
    const list = await api("list");
    assert.equal(list.status, 200);
    assert.ok(records(list.body["sessions"]).some((session) => session["id"] === "main-upgrade"));
    const reply = nextMessage(main);
    assert.equal(
      (await api("send", { to: "main-upgrade", message: "still connected" })).status,
      200,
    );
    assert.equal((await reply).from.id, remoteId);
    assert.doesNotMatch(bridge.output(), /"event":"session_closed"/);
    const resumed: string[] = [];
    child.on("message", (from: unknown, message: unknown) =>
      resumed.push(envelope({ from, message }).message.id),
    );
    await child.connect(childRegistration, "child-upgrade");
    assert.equal(child.sessionId, "child-upgrade");
    await child.listSessions(); // All retained deliveries precede this reply.
    assert.deepEqual(resumed, [retained.id, ...queued]);
    assert.deepEqual(warmEvents, []);
  },
);

for (const phase of ["registering", "registered"] as const) {
  nodeTest(
    `bridge follows a handoff while ${phase} and joins the retiring transport`,
    { timeout: 12000 },
    async (t) => {
      const path = getBrokerSocketPath();
      const standby = join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "standby");
      const successor = start("src/pi-intercom/broker/broker.ts", [], process.env);
      t.after(() => stop(successor.child));
      await successor.wait(/broker started/);
      const observer = new IntercomClient();
      await observer.connect({ cwd: repo, model: "observer" });
      t.after(() => observer.disconnect());
      renameSync(path, standby);
      const first = Promise.withResolvers<Socket>();
      let redirects = 0;
      const old = createServer({ allowHalfOpen: true }, (socket) => {
        first.resolve(socket);
        socket.on(
          "data",
          createMessageReader(
            (value) => {
              const request = record(value);
              if (request["type"] === "register") {
                redirects++;
                if (phase === "registered" || redirects === 2) {
                  renameSync(standby, path);
                }
                socket.cork();
                if (phase === "registered") {
                  writeMessage(socket, { type: "registered", sessionId: request["requestedId"] });
                }
                writeMessage(socket, { type: "reconnect" });
                socket.uncork();
                if (phase === "registering") {
                  socket.end();
                }
              }
            },
            (err) => socket.destroy(err),
          ),
        );
      });
      old.listen(path);
      await once(old, "listening");
      t.after(() => old.close());
      let retired = false;
      const session = new Session(
        {
          allowed: () => true,
          losses: () => 0,
          lost: (_fp, count) => {
            assert.equal(count, 0);
          },
          retired: () => {
            retired = true;
          },
        },
        { name: "remote", fingerprint256: "ab".repeat(32), cwd: repo },
        Date.now() + 60000,
      );
      const closing = new Fault(503, "shutdown", "Bridge shutdown");
      t.after(async () => {
        session.close(closing);
        await session.settled();
      });
      const connected = session.connect();
      const oldSocket = await first.promise;
      const oldFin = once(oldSocket, "end");
      t.after(() => oldSocket.destroy());
      await connected;
      assert.equal(redirects, phase === "registering" ? 2 : 1);
      const id = `remote-${"ab".repeat(32)}`;
      assert.ok((await observer.listSessions()).some((peer) => peer.id === id));
      const removed = once(observer, "session_left");
      session.close(closing);
      assert.deepEqual(await removed, [id]);
      await oldFin;
      if (phase === "registered") {
        assert.equal(retired, false, "the successor closed, but the old broker still owes FIN");
      }
      oldSocket.end();
      assert.deepEqual(await session.settled(), { kind: "retired" });
      assert.equal(retired, true);
    },
  );
}
