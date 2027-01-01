import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, isRecord } from "../shared/unknown.ts";
import { activateBridge } from "./bridge-activation.ts";
import { brokerLaunchArgs } from "./broker/artifact.ts";
import { getBrokerRuntimeDir, getBrokerSocketPath } from "./broker/paths.ts";
import { readBrokerOwner } from "./broker/pid.ts";
import { getBrokerSpawnOptions, readBrokerStatus } from "./broker/spawn.ts";
import {
  brokerPackageBuild,
  isBrokerCommit,
  isBrokerVersion,
  parseBrokerBuild,
  parseBrokerStatus,
  type BrokerBuild,
  type BrokerStatus,
} from "./broker/version.ts";
import { loadConfig } from "./config.ts";

interface BrokerReceipt {
  status: "ok" | "updated" | "unchanged" | "skipped" | "failed";
  detail: string;
  version?: string;
  previous_version?: string;
  commit?: string | undefined;
  equivalent_to?: string;
  pid?: number;
}

const brokerEntry = join(import.meta.dirname, "broker/broker.js");

function idleBroker(): BrokerReceipt {
  return { status: "skipped", detail: "No running Intercom broker." };
}

async function inspectBroker(): Promise<BrokerReceipt | BrokerStatus> {
  if (!lstatSync(getBrokerSocketPath(), { throwIfNoEntry: false })) {
    const owner = readBrokerOwner(join(getBrokerRuntimeDir(), "broker.pid"));
    switch (owner.kind) {
      case "absent":
        return idleBroker();
      case "uncertain":
        throw new Error(owner.reason);
      case "live":
        return { status: "failed", pid: owner.pid, detail: "Live broker PID without a socket." };
    }
  }
  return await readBrokerStatus(2000);
}

function upgradeBroker(): BrokerReceipt {
  const output = execFileSync(process.execPath, [brokerEntry, "--upgrade"], {
    encoding: "utf8",
    stdio: "pipe",
    timeout: 20_000,
  });
  const payload: unknown = JSON.parse(output);
  if (!isRecord(payload)) {
    throw new Error("Expected an Intercom broker upgrade receipt.");
  }
  const { status, previousVersion } = payload;
  if (status === "not-running") {
    return idleBroker();
  }
  const build = parseBrokerStatus(payload);
  if (
    !build ||
    (status !== "upgraded" && status !== "up-to-date") ||
    !isBrokerVersion(previousVersion)
  ) {
    throw new Error("Invalid Intercom broker upgrade receipt.");
  }
  const changed = status === "upgraded";
  return {
    status: changed ? "updated" : "unchanged",
    detail: changed ? "Upgraded Intercom broker." : "Intercom broker already current.",
    version: build.version,
    commit: build.commit,
    previous_version: previousVersion,
    pid: build.pid,
  };
}

function probeInstalledBroker(agentDir: string): unknown {
  const config = loadConfig(undefined, agentDir);
  const configured = [...config.brokerArgs, brokerEntry];
  const args = brokerLaunchArgs(config.brokerCommand, configured);
  if (args === configured) {
    return undefined;
  }
  const { cwd, env } = getBrokerSpawnOptions(agentDir);
  const output = execFileSync(process.execPath, [...args, "--artifact-probe"], {
    cwd,
    env,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 3000,
  });
  const payload: unknown = JSON.parse(output);
  return payload;
}

function sameBrokerProof(live: BrokerStatus, current: BrokerStatus): boolean {
  return (
    current.pid === live.pid &&
    current.commit === live.commit &&
    current.version === live.version &&
    current.artifact === live.artifact &&
    current.agentDir === live.agentDir &&
    current.root === live.root
  );
}

function matchesInstalledProbe(
  payload: unknown,
  installed: BrokerBuild,
  artifact: string,
): boolean {
  const probed = parseBrokerBuild(payload);
  return (
    isRecord(payload) &&
    payload["artifact"] === artifact &&
    probed?.version === installed.version &&
    probed.commit === installed.commit &&
    probed.root === installed.root
  );
}

async function equivalentBroker(
  live: BrokerReceipt | BrokerStatus | undefined,
  installed: BrokerBuild,
  commit: string,
  check: boolean,
): Promise<BrokerReceipt | undefined> {
  if (
    live === undefined ||
    "status" in live ||
    live.commit === undefined ||
    live.commit === commit ||
    live.version !== installed.version ||
    live.artifact === undefined ||
    live.agentDir === undefined
  ) {
    return undefined;
  }
  try {
    const payload = probeInstalledBroker(live.agentDir);
    if (!matchesInstalledProbe(payload, installed, live.artifact)) {
      return undefined;
    }
    // A handoff may have completed while the installed image was being loaded.
    const current = await readBrokerStatus();
    if (!sameBrokerProof(live, current)) {
      return undefined;
    }
    return {
      status: check ? "ok" : "unchanged",
      detail: "The running Intercom broker is runtime-equivalent to the installed build.",
      version: live.version,
      commit: live.commit,
      equivalent_to: commit,
      pid: live.pid,
    };
  } catch {
    return undefined;
  }
}

function inspectedReceipt(inspected: BrokerReceipt | BrokerStatus): BrokerReceipt {
  return "status" in inspected
    ? inspected
    : {
        status: "ok",
        detail: "Intercom broker is running the installed build.",
        version: inspected.version,
        commit: inspected.commit,
        pid: inspected.pid,
      };
}

async function activateBroker(
  installed: BrokerBuild,
  target: BrokerBuild,
  check: boolean,
  strict: boolean,
): Promise<BrokerReceipt> {
  try {
    const inspected = check
      ? await inspectBroker()
      : await readBrokerStatus().catch(() => undefined);
    if (target.commit !== undefined && target.commit === installed.commit) {
      const equivalent = await equivalentBroker(inspected, installed, target.commit, check);
      if (equivalent !== undefined) {
        return equivalent;
      }
    }
    const receipt =
      check && inspected !== undefined ? inspectedReceipt(inspected) : upgradeBroker();
    if (receipt.status === "skipped" || receipt.status === "failed") {
      return receipt;
    }
    const matches = target.commit === undefined ? !strict : receipt.commit === target.commit;
    if (receipt.version !== target.version || !matches) {
      return {
        ...receipt,
        status: "failed",
        detail: `Expected Intercom broker ${target.version} @ ${target.commit ?? "unknown"}.`,
      };
    }
    return receipt;
  } catch (error) {
    return { status: "failed", detail: errorMessage(error) };
  }
}

async function activate() {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean" },
      check: { type: "boolean", default: false },
      commit: { type: "string" },
      strict: { type: "boolean", default: false },
      "no-bridge": { type: "boolean", default: false },
    },
  });
  const installed = brokerPackageBuild();
  const commit: unknown = values.commit?.toLowerCase() ?? installed.commit;
  if (commit !== undefined && !isBrokerCommit(commit)) {
    throw new Error("Expected a full Git commit SHA.");
  }
  // A guarded check may ask about a future build. Never label an older install with that SHA.
  if (!values.check && installed.commit !== undefined && commit !== installed.commit) {
    throw new Error(
      `Installed pi-subagents commit is ${installed.commit}, expected ${String(commit)}.`,
    );
  }
  const target = { version: installed.version, commit };
  const bridge = await activateBridge(target, values.check, values.strict, values["no-bridge"]);
  // Reloading durable bridge presence can itself start a broker. Inspect the resulting owner.
  const broker = await activateBroker(installed, target, values.check, values.strict);
  return { bridge, broker };
}

const receipt = await activate().catch((error: unknown) => {
  const failure = { status: "failed", detail: errorMessage(error) };
  return { bridge: failure, broker: failure };
});
console.log(JSON.stringify(receipt));
if (receipt.bridge.status === "failed" || receipt.broker.status === "failed") {
  process.exitCode = 1;
}
