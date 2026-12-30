import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import {
  isBrokerRunning,
  readBrokerStatus,
  waitForOwnerExit,
} from "../../src/pi-intercom/broker/spawn.ts";
import { brokerPackageVersion } from "../../src/pi-intercom/broker/version.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import intercom from "../../src/pi-intercom/index.ts";
import { hasErrorCode } from "../../src/shared/unknown.ts";
import { json, text } from "../support/assertions.ts";
import { deferCleanup, killIfPresent, removeTempDir } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const runNode = promisify(execFile);

function writeProfile(root: string, name: string, config: Record<string, unknown>): string {
  const directory = path.join(root, name);
  const configDirectory = path.join(directory, "intercom");
  mkdirSync(configDirectory, { recursive: true });
  writeFileSync(path.join(configDirectory, "config.json"), JSON.stringify(config));
  return directory;
}

nodeTest(
  "cold-started broker preserves the session's bound profile across upgrades",
  { skip: process.platform === "win32" },
  async (t) => {
    const previousPath = process.env["PATH"];
    const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
    const previousRuntime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const runtime = mkdtempSync(path.join(path.dirname(previousRuntime), "i"));
    const root = mkdtempSync(path.join(text(process.env["HOME"]), "profile-"));
    const ambientProfile = writeProfile(root, "ambient", {
      device: "home",
      otherDevices: ["near"],
    });
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const sshLog = path.join(root, "ssh-queries.log");
    const ref = "a".repeat(64);
    const response = JSON.stringify({
      version: 1,
      now: Date.now(),
      sessions: [
        {
          id: "remote-peer",
          name: "remote",
          cwd: ".",
          model: "pi",
          leadSignals: { refs: [ref], dependencies: [] },
        },
      ],
    });
    const sshHelperPath = path.join(root, "fake-ssh.mjs");
    writeFileSync(
      sshHelperPath,
      `import fs from "node:fs";
const args = process.argv.slice(2);
let index = 0;
while (args[index] === "-o" || args[index] === "-S") index += 2;
fs.appendFileSync(${JSON.stringify(sshLog)}, \`\${process.ppid} \${args[index] ?? "probe"}\\n\`);
process.stdout.write(${JSON.stringify(`${response}\n`)});
`,
    );
    const sshPath = path.join(bin, "ssh");
    const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      sshPath,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(sshHelperPath)} "$@"\n`,
      { mode: 0o755 },
    );
    let canExecuteFakeSsh = false;
    try {
      execFileSync(sshPath);
      canExecuteFakeSsh = true;
    } catch (error) {
      if (!hasErrorCode(error, "EACCES")) {
        throw error;
      }
    }
    rmSync(sshLog, { force: true });
    const sshQueries = (): Array<{ pid: string; device: string }> => {
      if (!canExecuteFakeSsh || !existsSync(sshLog)) {
        return [];
      }
      return readFileSync(sshLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [pid = "", device = ""] = line.split(" ", 2);
          return { pid, device };
        });
    };
    const boundLauncherMarker = path.join(root, "bound-launcher.pid");
    const boundProfile = writeProfile(root, "bound", {
      device: "home",
      otherDevices: ["far"],
      brokerArgs: [
        "--import",
        `data:text/javascript,${encodeURIComponent(
          `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(boundLauncherMarker)}, String(process.pid));`,
        )}`,
      ],
    });
    process.env["PI_CODING_AGENT_DIR"] = ambientProfile;
    process.env["PI_INTERCOM_RUNTIME_DIR"] = runtime;
    process.env["PATH"] = `${bin}${path.delimiter}${previousPath ?? ""}`;
    deferCleanup(t, () => {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
      }
      if (previousAgentDir === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
      }
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previousRuntime;
      removeTempDir(runtime);
      removeTempDir(root);
    });
    deferCleanup(t, async () => {
      const owner = readBrokerOwner(path.join(runtime, "broker.pid"));
      if (owner.kind !== "live") {
        return;
      }
      killIfPresent(owner.pid, "SIGTERM");
      if (!(await waitForOwnerExit(owner, 5000))) {
        killIfPresent(owner.pid, "SIGKILL");
        assert.ok(await waitForOwnerExit(owner, 5000), "broker cleanup");
      }
    });
    const fixture = await createNativeSessionFixture({
      cwd: root,
      agentDir: boundProfile,
      configure: intercom,
      bindExtensions: false,
    });
    deferCleanup(t, async () => {
      await fixture.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await fixture.dispose();
    });
    const startEvent: SessionStartEvent = Object.assign(
      { type: "session_start" as const, reason: "startup" as const },
      { agentDir: boundProfile },
    );
    await fixture.session.extensionRunner.emit(startEvent);
    await waitFor(isBrokerRunning, "broker spawned from bound profile");

    const assertBoundProfile = (agentDir: string | undefined): void => {
      assert.equal(agentDir, boundProfile);
      const config = loadConfig(() => undefined, boundProfile);
      assert.equal(config.device, "home");
      assert.deepEqual(config.otherDevices, ["far"]);
    };
    const assertLiveDeviceLeads = async (label: string, pid: number): Promise<void> => {
      if (!canExecuteFakeSsh) {
        return;
      }
      const before = sshQueries().length;
      const witness = new IntercomClient();
      try {
        await witness.connect({
          name: `witness-${pid}`,
          cwd: root,
          model: "fixture",
          incarnation: randomUUID(),
        });
        witness.updatePresence({
          leadPaths: [],
          leadDevices: ["far", "near"],
          leadSignals: { refs: [ref], dependencies: [] },
        });
        await waitFor(async () => {
          const rows = await witness.projectLeads(true);
          return rows?.some((row) => row.id === "remote-peer@far") === true;
        }, `${label} bound profile device lead discovery`);
        const rows = await witness.projectLeads(true);
        assert.equal(
          rows?.some((row) => row.id === "remote-peer@near"),
          false,
          `${label} excludes ambient device lead`,
        );
      } finally {
        await witness.disconnect();
      }
      const queried = sshQueries().slice(before);
      assert.ok(queried.length > 0, `${label} queried device leads`);
      assert.ok(
        queried.every((query) => query.pid === String(pid)),
        `${label} queries came from the live broker`,
      );
      assert.deepEqual(
        [...new Set(queried.map((query) => query.device))],
        ["far"],
        `${label} queries only the bound profile's device`,
      );
    };
    const cold = await readBrokerStatus(2000);
    assertBoundProfile(cold.agentDir);
    assert.equal(cold.version, brokerPackageVersion());
    assert.equal(readFileSync(boundLauncherMarker, "utf8"), String(cold.pid));
    assert.equal(process.env["PI_CODING_AGENT_DIR"], ambientProfile);
    await assertLiveDeviceLeads("cold start", cold.pid);

    const releaseRoot = path.join(root, "release");
    mkdirSync(releaseRoot, { recursive: true });
    cpSync(path.resolve("src"), path.join(releaseRoot, "src"), { recursive: true });
    symlinkSync(path.resolve("node_modules"), path.join(releaseRoot, "node_modules"));
    const setReleaseVersion = (version: string): void => {
      writeFileSync(
        path.join(releaseRoot, "package.json"),
        JSON.stringify({ type: "module", version }),
      );
    };
    const releaseBroker = path.join(releaseRoot, "src/pi-intercom/broker/broker.ts");
    const releaseSpawn = path.join(releaseRoot, "src/pi-intercom/broker/spawn.ts");
    const [major = "0"] = brokerPackageVersion().split(".");
    const baseMajor = Number(major);

    const explicitVersion = `${String(baseMajor + 1)}.0.0`;
    setReleaseVersion(explicitVersion);
    const upgrade = json(
      (await runNode(process.execPath, [releaseBroker, "--upgrade"], { timeout: 15_000 })).stdout,
    );
    assert.equal(upgrade["status"], "upgraded");
    const explicit = await readBrokerStatus(2000);
    assert.equal(explicit.pid, upgrade["pid"]);
    assert.notEqual(explicit.pid, cold.pid);
    assert.equal(explicit.version, explicitVersion);
    assertBoundProfile(explicit.agentDir);
    assert.equal(readFileSync(boundLauncherMarker, "utf8"), String(explicit.pid));
    await assertLiveDeviceLeads("explicit upgrade", explicit.pid);

    const optionedVersion = `${String(baseMajor + 2)}.0.0`;
    setReleaseVersion(optionedVersion);
    await runNode(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { upgradeRunningBroker } from ${JSON.stringify(pathToFileURL(releaseSpawn).href)};\nawait upgradeRunningBroker(${JSON.stringify(ambientProfile)});`,
      ],
      { timeout: 15_000 },
    );
    const optioned = await readBrokerStatus(2000);
    assert.notEqual(optioned.pid, explicit.pid);
    assert.equal(optioned.version, optionedVersion);
    assertBoundProfile(optioned.agentDir);
    assert.equal(readFileSync(boundLauncherMarker, "utf8"), String(optioned.pid));
    await assertLiveDeviceLeads("explicit options upgrade", optioned.pid);

    const automaticVersion = `${String(baseMajor + 3)}.0.0`;
    setReleaseVersion(automaticVersion);
    await runNode(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { ensureBrokerReady } from ${JSON.stringify(pathToFileURL(releaseSpawn).href)};\nawait ensureBrokerReady(process.execPath, []);`,
      ],
      { timeout: 15_000 },
    );
    const automatic = await readBrokerStatus(2000);
    assert.notEqual(automatic.pid, optioned.pid);
    assert.equal(automatic.version, automaticVersion);
    assertBoundProfile(automatic.agentDir);
    assert.equal(readFileSync(boundLauncherMarker, "utf8"), String(automatic.pid));
    await assertLiveDeviceLeads("automatic upgrade", automatic.pid);
  },
);
