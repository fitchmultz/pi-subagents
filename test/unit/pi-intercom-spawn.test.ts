import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs, { rmSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import childProcess, { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import { brokerPackageVersion, compareVersions } from "../../src/pi-intercom/broker/version.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { json, strings, text } from "../support/assertions.ts";
import { deferCleanup, killIfPresent } from "../support/cleanup.ts";
import {
  brokerStatusFixture,
  fixtureRuntime,
  startIncumbent,
} from "../support/intercom-broker-spawn.ts";
import {
  ensureBrokerReady,
  getBrokerSpawnOptions,
  upgradeRunningBroker,
  waitForOwnerExit,
} from "../../src/pi-intercom/broker/spawn.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pidDir = fixtureRuntime();

nodeTest("upgrade requires a valid owner version matching the broker status", async () => {
  const currentVersion = brokerPackageVersion();
  const [major = "0"] = currentVersion.split(".");
  const newerVersion = `${String(Number(major) + 1)}.0.0`;
  assert.equal(compareVersions(newerVersion, currentVersion), 1);
  const child = spawn(process.execPath, ["src/pi-intercom/broker/broker.ts"], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data");
    const file = path.join(pidDir, "broker.pid");
    const record = readFileSync(file, "utf8");
    for (const invalid of ["", "version malformed", "version 0.52.130\nversion 0.52.131"]) {
      writeFileSync(file, record.replace(/^version .*$/m, invalid));
      await assert.rejects(upgradeRunningBroker(), /ownership is uncertain; refusing takeover/);
    }
    writeFileSync(file, record.replace(/^version .*$/m, `version ${newerVersion}`));
    await assert.rejects(upgradeRunningBroker(), /status does not match the observed owner/);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
});

const fakeBrokerPath = path.join(projectRoot, "test/fixtures/intercom-fake-broker-replacement.ts");

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function assertResolvedUpgradeCommand(message: string): void {
  const match = /"node (?:\S+|'(?:[^']|'\\'')*') --upgrade"/.exec(message);
  assert.ok(match !== null, `expected resolved upgrade command in: ${message}`);
  assert.match(match[0], /broker\.(?:ts|js)'? --upgrade"$/);
}

function writeProfileConfig(root: string, name: string, config: Record<string, unknown>): string {
  const directory = path.join(root, name);
  fs.mkdirSync(path.join(directory, "intercom"), { recursive: true });
  writeFileSync(path.join(directory, "intercom/config.json"), JSON.stringify(config));
  return directory;
}

async function stopLiveOwner(pidPath: string): Promise<void> {
  const owner = readBrokerOwner(pidPath);
  if (owner.kind !== "live") {
    return;
  }
  killIfPresent(owner.pid, "SIGTERM");
  if (!(await waitForOwnerExit(owner, 3000))) {
    killIfPresent(owner.pid, "SIGKILL");
    assert.ok(await waitForOwnerExit(owner, 3000), "fake broker cleanup");
  }
}

nodeTest(
  "pre-status legacy broker still upgrades with --upgrade and no launch agentDir",
  async (t) => {
    const home = text(process.env["HOME"]);
    const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
    delete process.env["PI_CODING_AGENT_DIR"];
    const root = fs.mkdtempSync(path.join(home, "spawn-"));
    const logPath = path.join(root, "launch.log");
    const ambient = writeProfileConfig(path.join(home, ".pi"), "agent", {
      brokerArgs: [fakeBrokerPath, logPath, "takeover"],
    });
    const fixture = brokerStatusFixture();
    const pidPath = path.join(pidDir, "broker.pid");
    const incumbent = await startIncumbent();
    deferCleanup(t, async () => {
      await stopLiveOwner(pidPath);
      await incumbent.dispose();
      await fixture.close();
      rmSync(pidPath, { force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(ambient, { recursive: true, force: true });
      if (previousAgentDir === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
      }
    });
    await fixture.listen((socket) => socket.destroy());
    writeFileSync(pidPath, incumbent.record);

    const receipt = await upgradeRunningBroker();
    assert.equal(receipt.status, "upgraded");
    assert.notEqual(receipt.pid, incumbent.pid);
    const launch = json(readFileSync(logPath, "utf8").trim());
    const args = strings(launch["args"]);
    assert.equal(args.at(-3), "--upgrade");
    assert.equal(args.at(-2), "--replace-pid");
    assert.equal(args.at(-1), String(incumbent.pid));
    assert.equal(launch["agentDir"], null, "legacy takeover kept launch.agentDir undefined");
    await incumbent.exited;
  },
);

nodeTest(
  "automatic upgrade rejects a pre-status legacy broker without launch agentDir",
  async (t) => {
    const fixture = brokerStatusFixture();
    const pidPath = path.join(pidDir, "broker.pid");
    const incumbent = await startIncumbent();
    deferCleanup(t, async () => {
      await stopLiveOwner(pidPath);
      await incumbent.dispose();
      await fixture.close();
      rmSync(pidPath, { force: true });
    });
    await fixture.listen((socket) => socket.destroy());
    writeFileSync(pidPath, incumbent.record);

    await assert.rejects(ensureBrokerReady(process.execPath, []), (error: Error) => {
      assert.match(
        error.message,
        /Running broker closed before reporting its profile; run an explicit broker upgrade/,
      );
      assertResolvedUpgradeCommand(error.message);
      assert.doesNotMatch(error.message, /newer package version/);
      assert.doesNotMatch(error.message, /node dist\/pi-intercom\/broker\/broker\.js/);
      assert.doesNotMatch(error.message, /exited before takeover/);
      return true;
    });
    assert.equal(readFileSync(pidPath, "utf8"), incumbent.record);
  },
);

for (const scenario of ["timeout", "mismatch"] as const) {
  nodeTest(
    `upgrade fails closed on broker status ${scenario} even with an explicit agentDir`,
    async (t) => {
      const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-"));
      const logPath = path.join(root, "launch.log");
      const profile = writeProfileConfig(root, "caller", {
        brokerArgs: [fakeBrokerPath, logPath, "fail"],
      });
      const fixture = brokerStatusFixture();
      const pidPath = path.join(pidDir, "broker.pid");
      const incumbent = await startIncumbent();
      writeFileSync(pidPath, incumbent.record);
      deferCleanup(t, async () => {
        await stopLiveOwner(pidPath);
        await incumbent.dispose();
        await fixture.close();
        rmSync(pidPath, { force: true });
        rmSync(root, { recursive: true, force: true });
      });
      if (scenario === "timeout") {
        await fixture.listen(() => undefined);
      } else {
        await fixture.listen((socket) =>
          writeMessage(socket, {
            type: "broker_status",
            pid: incumbent.pid + 1,
            version: brokerPackageVersion(),
          }),
        );
      }

      await assert.rejects(upgradeRunningBroker(profile), (error: Error) => {
        assert.match(
          error.message,
          scenario === "timeout"
            ? /Broker status timed out/
            : /Broker status does not match the observed owner/,
        );
        assert.doesNotMatch(error.message, /exited before takeover/);
        return true;
      });
      assert.equal(
        fs.existsSync(logPath),
        false,
        "status failure must not launch a replacement under the caller profile",
      );
      assert.equal(readFileSync(pidPath, "utf8"), incumbent.record);
    },
  );
}

nodeTest("automatic upgrade does not execute another profile's custom brokerCommand", async (t) => {
  const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-"));
  const logPath = path.join(root, "launch.log");
  const customBroker = path.join(root, "custom-broker");
  writeFileSync(
    customBroker,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fakeBrokerPath)} "$@"\n`,
  );
  const incumbentProfile = writeProfileConfig(root, "incumbent", {
    brokerCommand: "/bin/sh",
    brokerArgs: [customBroker, logPath, "takeover"],
  });
  const fixture = brokerStatusFixture();
  const pidPath = path.join(pidDir, "broker.pid");
  const incumbent = await startIncumbent();
  deferCleanup(t, async () => {
    await stopLiveOwner(pidPath);
    await incumbent.dispose();
    await fixture.close();
    rmSync(pidPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(pidPath, incumbent.record);
  await fixture.listen((socket) =>
    writeMessage(socket, {
      type: "broker_status",
      pid: incumbent.pid,
      version: "0.0.1",
      agentDir: incumbentProfile,
    }),
  );

  const warnings: Array<string | undefined> = [];
  const replaced = await ensureBrokerReady(process.execPath, [], (message) =>
    warnings.push(message),
  );
  assert.equal(replaced, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /custom brokerCommand/);
  assertResolvedUpgradeCommand(warnings[0] ?? "");
  assert.doesNotMatch(warnings[0] ?? "", /node dist\/pi-intercom\/broker\/broker\.js/);
  assert.match(warnings[0] ?? "", /The current broker keeps running/);
  assert.equal(fs.existsSync(logPath), false);
  assert.equal(readFileSync(pidPath, "utf8"), incumbent.record);

  const receipt = await upgradeRunningBroker();
  assert.equal(receipt.status, "upgraded");
  assert.notEqual(receipt.pid, incumbent.pid);
  const launch = json(readFileSync(logPath, "utf8").trim());
  const args = strings(launch["args"]);
  assert.ok(args.includes("--upgrade"));
  assert.equal(args.at(-2), "--replace-pid");
  assert.equal(args.at(-1), String(incumbent.pid));
  assert.equal(launch["agentDir"], incumbentProfile);
  await incumbent.exited;
});

nodeTest("getBrokerSpawnOptions detaches the broker with no inherited stdio", (t) => {
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  t.after(() => {
    if (previousAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    }
  });
  process.env["PI_CODING_AGENT_DIR"] = "/ambient/profile";
  const options = getBrokerSpawnOptions();
  assert.equal(options.detached, true);
  assert.equal(options.stdio, "ignore");
  assert.equal(options.cwd, projectRoot);
  assert.equal(options.env["PI_CODING_AGENT_DIR"], "/ambient/profile");
  assert.equal(
    getBrokerSpawnOptions("/bound/profile").env["PI_CODING_AGENT_DIR"],
    "/bound/profile",
  );
});

nodeTest(
  "explicit upgrade treats a vanished idle listener as not running but refuses a live unowned one",
  async (t) => {
    const fixture = brokerStatusFixture();
    deferCleanup(t, fixture.close);
    await fixture.listen((socket) => socket.destroy());
    await assert.rejects(upgradeRunningBroker(), /Broker PID record is absent/);
    const connect = net.connect;
    t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
      const socket = connect(options);
      socket.once("connect", () => {
        rmSync(fixture.socketPath);
      });
      return socket;
    });
    assert.deepEqual(await upgradeRunningBroker(), {
      status: "not-running",
      version: brokerPackageVersion(),
    });
  },
);

nodeTest(
  "cancelled startup releases its child error listener and handles a late error",
  { timeout: 5000 },
  async (t) => {
    const launched = Promise.withResolvers<ChildProcess>();
    const nativeSpawn = childProcess.spawn;
    const observe = t.mock.method(
      childProcess,
      "spawn",
      (command: string, args: readonly string[], options: SpawnOptions) => {
        const child = nativeSpawn(command, args, options);
        launched.resolve(child);
        return child;
      },
    );
    syncBuiltinESMExports();
    const controller = new AbortController();
    const waiting = assert.rejects(
      ensureBrokerReady(
        process.execPath,
        ["--eval", "setInterval(() => {}, 1000)"],
        undefined,
        undefined,
        controller.signal,
      ),
      /abort/i,
    );
    try {
      const child = await launched.promise;
      deferCleanup(t, async () => {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      });
      const [original] = child.listeners("error");
      assert.ok(original);
      controller.abort();
      await waiting;
      assert.ok(!child.listeners("error").includes(original));
      assert.equal(child.emit("error", new Error("late launch error")), true);
    } finally {
      controller.abort();
      observe.mock.restore();
      syncBuiltinESMExports();
    }
  },
);
