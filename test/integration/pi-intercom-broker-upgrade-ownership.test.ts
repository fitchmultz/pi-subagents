import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import {
  ensureBrokerReady,
  readBrokerStatus,
  spawnBrokerIfNeeded,
  waitForBroker,
} from "../../src/pi-intercom/broker/spawn.ts";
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
  checkoutBuild,
  configureBrokerArgs,
  configuredUpgrade,
  currentVersion,
  holdCandidate,
  isolateUpgrade,
  observeClaimRead,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

function observeContendedClaim(marker: string): string {
  return `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const open = fs.openSync; fs.openSync = (...args) => {
      try {return open(...args)} catch (e) {
        if (String(args[0]).endsWith('/broker.spawn.lock') && e.code === 'EEXIST') fs.writeFileSync(${JSON.stringify(marker)}, '');
        throw e;
      }
    }; syncBuiltinESMExports();`;
}

function startOrUpgrade(t: TestContext, args: string[]): Promise<boolean> {
  const controller = new AbortController();
  const startup = ensureBrokerReady(
    process.execPath,
    args,
    undefined,
    undefined,
    controller.signal,
  );
  const settled = startup.catch(() => undefined);
  deferCleanup(t, async () => {
    controller.abort();
    await settled;
  });
  return startup;
}

nodeTest("an exiting replacement launcher fails without displacing the incumbent", async (t) => {
  const dir = isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const wrapper = path.join(dir, "bad-launcher.mjs");
  writeFileSync(wrapper, "process.exit(9);");
  await assert.rejects(
    ensureBrokerReady(
      process.execPath,
      [wrapper],
      undefined,
      undefined,
      AbortSignal.timeout(6_000),
    ),
    /exited before takeover.*code 9/,
  );
  assert.equal((await readBrokerStatus()).pid, old.pid);
});

nodeTest("upgrade waits for a cold starter after the incumbent shuts down on idle", async (t) => {
  const dir = isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  assertDefined(old.pid);
  const exited = once(old, "exit");
  const socket = prepareBrokerSocketPath();
  const lock = path.join(path.dirname(socket), "broker.spawn.lock");
  const attempts = path.join(dir, "replace-attempts");
  const lost = `${attempts}.lost`;
  const losingLauncher = brokerGate(t, "first replacement launch");
  const coldPublication = brokerGate(t, "cold starter owns the claim");
  const claimRead = brokerGate(t, "upgrader keeps checking the cold claim");
  const upgrade = configuredUpgrade(
    preloadFlags(`${observeContendedClaim(lost)}
      const first = !fs.existsSync(${JSON.stringify(attempts)});
      fs.appendFileSync(${JSON.stringify(attempts)}, process.argv.at(-1) + '\\n');
      if (first) { ${losingLauncher.pause} }`),
    `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      let reads = 0;
      ${observeClaimRead(lock, `fs.existsSync(${JSON.stringify(lost)}) && ++reads === 3`, claimRead.pause)}`,
  );
  await losingLauncher.reached();
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!existsSync(pidPath()));

  const cold = startOrUpgrade(
    t,
    preloadFlags(`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(socket)}) { ${coldPublication.pause} }
        return rename(from, to);
      }; syncBuiltinESMExports();`),
  );
  await coldPublication.reached();
  losingLauncher.resume();
  // Keep publication paused through another ownership check. A stale retry has
  // already launched (and lost) by the third claim read if the old PID was reused.
  await claimRead.reached();
  coldPublication.resume();
  await cold;
  const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  stopReplacement(t, pid);
  claimRead.resume();

  assert.deepEqual(json((await upgrade).stdout), {
    status: "upgraded",
    previousVersion: "0.52.80",
    ...(await checkoutBuild()),
    pid,
  });
  assert.equal(readFileSync(attempts, "utf8"), `${old.pid}\n`);
});

nodeTest(
  "a failed replacement rechecks the owner after a competitor releases the claim",
  async (t) => {
    const dir = isolateUpgrade(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const exited = once(old, "exit");
    const file = pidPath();
    const lock = path.join(path.dirname(file), "broker.spawn.lock");
    const first = path.join(dir, "failed-once");
    const losingLauncher = brokerGate(t, "second replacement launch");
    const claimRead = brokerGate(t, "losing launcher exited before claim read");
    const upgrade = configuredUpgrade(
      preloadFlags(`import fs from 'node:fs';
      if (!fs.existsSync(${JSON.stringify(first)})) {
        fs.writeFileSync(${JSON.stringify(first)}, '');
        process.exit(1);
      }
      ${losingLauncher.pause}`),
      `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      import {ChildProcess} from 'node:child_process';
      let failures = 0;
      const emit = ChildProcess.prototype.emit;
      ChildProcess.prototype.emit = function (event, ...args) {
        if (event === 'exit' && args[0] === 1 && this.spawnargs.includes('--replace-pid')) failures++;
        return emit.call(this, event, ...args);
      };
      ${observeClaimRead(lock, "failures === 2", `failures++; ${claimRead.pause}`)}`,
    );
    await losingLauncher.reached();
    const winner = await holdCandidate(t, entry, old);
    losingLauncher.resume();
    await claimRead.reached();
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), old.pid);
    assert.ok(existsSync(lock));
    winner.resume();
    deferCleanup(t, async () => {
      winner.child.kill("SIGTERM");
      await winner.exited;
    });
    assert.deepEqual(await exited, [0, null]);
    await waitFor(() => !existsSync(lock), "winning candidate released the claim");
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), winner.child.pid);
    claimRead.resume();

    assert.deepEqual(json((await upgrade).stdout), {
      status: "upgraded",
      previousVersion: "0.52.80",
      ...(await checkoutBuild()),
      pid: winner.child.pid,
    });
  },
);

nodeTest("automatic startup cold-spawns when the incumbent shuts down on idle", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const exited = once(old, "exit");
  const replacement = brokerGate(t, "replacement launch before idle shutdown");
  const starting = startOrUpgrade(
    t,
    preloadFlags(`import fs from 'node:fs';
      if (process.argv.includes('--replace-pid')) { ${replacement.pause} }`),
  );
  await replacement.reached();
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!existsSync(pidPath()));
  replacement.resume();

  await starting;
  const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  stopReplacement(t, pid);
  assert.notEqual(pid, old.pid);
  const owner = await readBrokerStatus();
  assert.equal(owner.pid, pid);
  assert.equal(owner.version, currentVersion);
});

nodeTest("competing upgrades converge on the newest owner without a losing launch", async (t) => {
  const dir = isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const intermediate = await holdCandidate(t, release(t, "0.52.81"), old);
  const launches = path.join(dir, "launches");
  const flag = path.join(dir, "start.cjs");
  writeFileSync(
    flag,
    `require('node:fs').appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');`,
  );
  const observed = brokerGate(t, "newest upgrader sends status to the frozen listener");
  const upgrading = runNode(
    process.execPath,
    [
      ...preloadFlags(`import fs from 'node:fs';
        ${beforeBrokerFrame(
          "broker_status_request",
          `if (!fs.existsSync(${JSON.stringify(observed.marker)})) {
          const sent = write.call(this, frame, ...args);
          ${observed.pause}
          return sent;
        }`,
        )}`),
      "--input-type=module",
      "-e",
      `import { spawnBrokerIfNeeded } from "./src/pi-intercom/broker/spawn.ts";
        await spawnBrokerIfNeeded(process.execPath, ["--require", ${JSON.stringify(flag)}]);`,
    ],
    { timeout: 12_000, killSignal: "SIGKILL" },
  );
  void upgrading.catch(() => undefined);
  await observed.reached();
  intermediate.resume();
  observed.resume();
  await upgrading;
  const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  stopReplacement(t, pid);
  assert.deepEqual(await intermediate.exited, [0, null]);
  const owner = await readBrokerStatus();
  assert.equal(owner.pid, pid);
  assert.equal(owner.version, currentVersion);
  assert.equal(readFileSync(launches, "utf8"), `${pid}\n`);
});

nodeTest("a custom launcher warns before an explicit upgrade uses configured args", async (t) => {
  const dir = isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const exited = once(old, "exit");
  const marker = path.join(dir, "upgrade-arg.marker");
  configureBrokerArgs(
    preloadFlags(
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
    ),
  );
  const warnings: Array<string | undefined> = [];
  await spawnBrokerIfNeeded("node", [], (message) => warnings.push(message));
  assert.match(warnings.join("\n"), /automatic in-place upgrade is disabled/);
  assert.equal((await readBrokerStatus()).pid, old.pid);

  const receipt = json((await runNode(process.execPath, [entry, "--upgrade"])).stdout);
  const pid = numberValue(receipt["pid"]);
  stopReplacement(t, pid);
  assert.equal(receipt["status"], "upgraded");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(readFileSync(marker, "utf8"), String(pid));

  const cleared: Array<string | undefined> = [];
  await spawnBrokerIfNeeded("node", [], (message) => cleared.push(message));
  assert.deepEqual(cleared, [undefined]);
});

for (const uncertainty of ["version", "identity"] as const) {
  nodeTest(
    `automatic upgrade keeps the running broker when ${uncertainty} is uncertain`,
    async (t) => {
      isolateUpgrade(t);
      const old = await startBroker(t, release(t, "0.52.80"));
      writeFileSync(
        pidPath(),
        uncertainty === "version"
          ? `${String(old.pid)}\nversion invalid\n`
          : `${String(old.pid)}\nversion 0.52.80\n`,
      );
      const warnings: Array<string | undefined> = [];
      assert.equal(
        await ensureBrokerReady(process.execPath, [], (message) => warnings.push(message)),
        false,
      );
      assert.equal(warnings.length, 1);
      assert.doesNotMatch(warnings[0] ?? "", /--upgrade/);
      assert.match(warnings[0] ?? "", /The current broker keeps running/);
      assert.match(warnings[0] ?? "", /the new version can start once the current broker exits/);
      assert.match(
        warnings[0] ?? "",
        uncertainty === "version"
          ? /Invalid broker version record/
          : /has no verified native identity/,
      );
      assert.equal((await readBrokerStatus()).pid, old.pid);
    },
  );
}

nodeTest("a newer cold starter waits for PID publication and upgrades the winner", async (t) => {
  const dir = isolateUpgrade(t);
  const lost = path.join(dir, "lost-claim");
  const socketGate = brokerGate(t, "older starter owns the claim before publication");
  const pidGate = brokerGate(t, "listener is published without its PID");
  const file = pidPath();
  const socket = prepareBrokerSocketPath();
  const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to !== ${JSON.stringify(socket)}) return rename(from, to);
      { ${socketGate.pause} }
      rename(from, to);
      { ${pidGate.pause} }
    }; syncBuiltinESMExports();`;
  const startup = startBroker(t, release(t, "0.52.80"), preloadFlags(preload));
  void startup.catch(() => undefined);
  await socketGate.reached();
  const contender = startOrUpgrade(t, preloadFlags(observeContendedClaim(lost)));
  await waitFor(() => existsSync(lost), "newer cold starter lost the claim");
  socketGate.resume();
  await pidGate.reached();
  await assert.rejects(waitForBroker(100), /Broker failed to start within timeout/);
  pidGate.resume();
  const old = await startup;
  const exited = once(old, "exit");
  await contender;
  const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
  stopReplacement(t, pid);
  assert.deepEqual(await exited, [0, null]);
  const owner = await readBrokerStatus();
  assert.equal(owner.pid, pid);
  assert.equal(owner.version, currentVersion);
});
