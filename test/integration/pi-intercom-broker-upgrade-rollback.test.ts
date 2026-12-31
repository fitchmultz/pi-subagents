import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { isSpawnClaimActive } from "../../src/pi-intercom/broker/spawn-claim.ts";
import { assertDefined, json, numberValue } from "../support/assertions.ts";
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
  beforeBrokerFrame,
  brokerGate,
  configuredUpgrade,
  holdCandidate,
  isolateUpgrade,
  observeClaimRead,
  parkedPair,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

for (const role of ["observing", "initiating"]) {
  nodeTest(`${role} upgrade recovers after delayed publication_ack rollback`, async (t) => {
    isolateUpgrade(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const peers = await parkedPair(t);
    const mail = await peers.queue();
    const candidate = brokerGate(t, "candidate paused before publication_ack");
    const paused = `fs.existsSync(${JSON.stringify(candidate.marker)})`;
    const crashOnce = `if (!${paused}) {
      ${candidate.pause}
      process.kill(process.pid, 'SIGKILL');
    }`;
    const flags = preloadFlags(`import fs from 'node:fs';
      ${beforeBrokerFrame("publication_ack", crashOnce)}`);
    let candidateExit: Promise<unknown[]> | undefined;
    if (role === "observing") {
      const child = spawn(process.execPath, [...flags, entry, "--replace-pid", String(old.pid)], {
        detached: true,
        stdio: "ignore",
      });
      const exited = once(child, "exit");
      candidateExit = exited;
      deferCleanup(t, async () => {
        child.kill("SIGKILL");
        await exited;
      });
      await candidate.reached();
    }
    const file = pidPath();
    const lock = path.join(path.dirname(file), "broker.spawn.lock");
    const claimRead = brokerGate(t, "upgrader observed the active publication claim");
    const upgrade = configuredUpgrade(
      flags,
      `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      let reads = 0;
      ${observeClaimRead(lock, `${paused} && ++reads === 2`, claimRead.pause)}`,
    );
    await claimRead.reached();
    const candidatePid = Number(readFileSync(candidate.marker, "utf8"));
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), candidatePid);
    // Keep the incumbent from restoring its PID until the upgrader sees the failed handoff.
    old.kill("SIGSTOP");
    try {
      candidate.resume();
      await waitFor(() => !isSpawnClaimActive(lock), "candidate exited before publication_ack");
      if (candidateExit !== undefined) {
        // A zombie can lose its claim before its parent has reaped it.
        assert.deepEqual(await candidateExit, [null, "SIGKILL"]);
      } else {
        // The initiating CLI owns the child. Exercise an incomplete PID during rollback.
        writeFileSync(file, "");
      }
      claimRead.resume();
      assert.equal(
        await Promise.race([upgrade, delay(400)]),
        undefined,
        "the upgrader must wait for rollback instead of reporting a stopped broker",
      );
    } finally {
      old.kill("SIGCONT");
    }
    const receipt = json((await upgrade).stdout);
    const pid = numberValue(receipt["pid"]);
    stopReplacement(t, pid);
    assert.equal(receipt["status"], "upgraded");
    assert.notEqual(pid, old.pid);
    assert.notEqual(pid, candidatePid);
    await peers.resume(mail);
  });
}

nodeTest("a timed-out handoff resumes the incumbent and preserves accepted mail", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const peers = await parkedPair(t);
  const endpoints = [pidPath(), prepareBrokerSocketPath()];
  const before = endpoints.map((endpoint) => statSync(endpoint).ino);
  const candidate = await holdCandidate(t, entry, old);
  const mail = await peers.queue(); // Only the resumed incumbent can acknowledge.
  candidate.resume();
  assert.deepEqual(await candidate.exited, [1, null]);
  assert.deepEqual(
    endpoints.map((endpoint) => statSync(endpoint).ino),
    before,
  );
  await peers.resume(mail);
});

for (const failure of [
  "incumbent death",
  ...(process.platform === "android"
    ? ["incumbent death with staged socket", "incumbent death with orphan exchanging staged PID"]
    : []),
  "candidate death",
  "rename failure",
] as const) {
  nodeTest(`${failure} at listener switch preserves acknowledged parked mail`, async (t) => {
    const dir = isolateUpgrade(t);
    const file = pidPath();
    const socket = prepareBrokerSocketPath();
    const marker = path.join(dir, "switch");
    const gate = `${marker}.fifo`;
    await runNode("mkfifo", [gate]);
    const orphan = failure === "incumbent death with orphan exchanging staged PID";
    const finished = `${gate}.finished`;
    if (orphan) {
      await runNode("mkfifo", [finished]);
    }
    const pause = `
      fs.writeFileSync(${JSON.stringify(marker)}, '');
      fs.readFileSync(${JSON.stringify(gate)});`;
    const preload = `import fs from 'node:fs'; import child from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      function publish(to, perform) {
        if (${JSON.stringify(orphan)} || to !== ${JSON.stringify(socket)}) return perform();
        if (${JSON.stringify(failure === "rename failure")}) throw new Error('socket rename failed');
        if (${JSON.stringify(failure !== "incumbent death with staged socket")}) perform();
        ${pause}
      }
      if (process.platform === 'android') {
        const exec = child.execFileSync;
        child.execFileSync = (cmd, args, ...rest) => {
          const perform = () => exec(cmd, args, ...rest);
          if (${JSON.stringify(orphan)} && args?.includes('--exchange') &&
              args.at(-1) === ${JSON.stringify(file)}) {
            // The helper outlives its broker. Hold it just before the exchange.
            return exec('timeout', ['15', process.execPath, '-e', ${JSON.stringify(`
              const fs = require('node:fs');
              ${pause}
              const result = require('node:child_process').spawnSync(process.argv[1], process.argv.slice(2));
              fs.writeFileSync(${JSON.stringify(finished)}, String(result.status));
            `)}, cmd, ...args]);
          }
          return args?.includes('--exchange') ? publish(args.at(-1), perform) : perform();
        };
      } else {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          const perform = () => rename(from, to);
          return from.endsWith('.' + process.pid + '.tmp') || from.endsWith('/c' + process.pid)
            ? perform() : publish(to, perform);
        };
      }
      syncBuiltinESMExports();`;
    const old = await startBroker(t, release(t, "0.52.80"), preloadFlags(preload));
    const before = [file, socket].map((p) => statSync(p).ino);
    const peers = await parkedPair(t);
    const mail = await peers.queue();
    // Finish the exchange between the recovering candidate's inode check and rename.
    assertDefined(old.pid);
    const recovery = orphan
      ? `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from === ${JSON.stringify(`${file}.${old.pid}.tmp`)}) {
          fs.writeFileSync(${JSON.stringify(gate)}, 'exchange');
          if (fs.readFileSync(${JSON.stringify(finished)}, 'utf8') !== '0') throw new Error('exchange failed');
        }
        return rename(from, to);
      }; syncBuiltinESMExports();`
      : "";
    const candidate = await holdCandidate(t, entry, old, recovery);
    candidate.resume();
    if (failure !== "rename failure") {
      await waitFor(() => existsSync(marker), "incumbent reached the interrupted endpoint switch");
    }
    if (failure.startsWith("incumbent death")) {
      const contended = `${marker}.contended`;
      const statusObserved = `import fs from 'node:fs';
        ${beforeBrokerFrame("broker_status_request", `fs.writeFileSync(${JSON.stringify(contended)}, '');`)}`;
      const cli = runNode(process.execPath, [...preloadFlags(statusObserved), entry, "--upgrade"], {
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      void cli.catch(() => undefined);
      await waitFor(
        () => existsSync(contended),
        "concurrent --upgrade observed the uncommitted listener before waiting",
      );
      const exited = once(old, "exit");
      old.kill("SIGKILL");
      await exited;
      await waitFor(
        () => Number.parseInt(readFileSync(file, "utf8"), 10) === candidate.child.pid,
        "candidate finished the interrupted publication",
      );
      const receipt = json((await cli).stdout);
      assert.equal(receipt["status"], "upgraded");
      assert.equal(receipt["pid"], candidate.child.pid);
    } else {
      if (failure === "candidate death") {
        candidate.child.kill("SIGKILL");
        assert.deepEqual(await candidate.exited, [null, "SIGKILL"]);
        writeFileSync(gate, "resume");
      } else {
        assert.deepEqual(await candidate.exited, [1, null]);
      }
      await waitFor(
        () => statSync(socket).ino === before[1] && statSync(file).ino === before[0],
        "incumbent restored its listener and PID file",
      );
    }
    await peers.resume(mail);
    if (failure.startsWith("incumbent death")) {
      candidate.child.kill("SIGTERM");
      await candidate.exited;
    }
  });
}

nodeTest("a stalled incumbent cannot keep the upgrade candidate's spawn claim", async (t) => {
  const dir = isolateUpgrade(t);
  const old = await startBroker(
    t,
    release(t, "0.52.80"),
    preloadFlags(`import {Socket} from 'node:net';
      const timeout = Socket.prototype.setTimeout;
      Socket.prototype.setTimeout = function(ms, listener) {
        return timeout.call(this, ms === 5000 ? 0 : ms, listener);
      };`),
  );
  const active = new IntercomClient();
  deferCleanup(t, () => active.disconnect());
  await active.connect({ cwd: "/incumbent", model: "fixture" });
  const prepared = path.join(dir, "handoff-prepared");
  const preload = `import { writeFileSync } from 'node:fs';
    ${beforeBrokerFrame("ready_to_commit", `writeFileSync(${JSON.stringify(prepared)}, ''); return true;`)}
    const timeout = Socket.prototype.setTimeout;
    const armed = new WeakSet();
    Socket.prototype.setTimeout = function(ms, listener) {
      const renewed = ms === 5000 && armed.has(this);
      if (ms === 5000) armed.add(this);
      return timeout.call(this, renewed ? 200 : ms, listener);
    };`;
  await assert.rejects(
    runNode(process.execPath, [...preloadFlags(preload), entry, "--replace-pid", String(old.pid)], {
      timeout: 12_000,
    }),
    /Broker upgrade preparation timed out/u,
  );
  assert.equal(existsSync(prepared), true, "the incumbent sent upgrade_prepared before stalling");
  assert.equal(existsSync(path.join(path.dirname(pidPath()), "broker.spawn.lock")), false);
  assert.equal((await active.listSessions())[0]?.id, active.sessionId);
});
