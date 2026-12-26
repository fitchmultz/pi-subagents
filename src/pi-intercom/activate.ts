import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, isRecord } from "../shared/unknown.ts";
import { activateBridge } from "./bridge-activation.ts";
import { getBrokerRuntimeDir, getBrokerSocketPath } from "./broker/paths.ts";
import { readBrokerOwner } from "./broker/pid.ts";
import { readBrokerStatus } from "./broker/spawn.ts";
import {
  brokerPackageBuild,
  isBrokerCommit,
  isBrokerVersion,
  parseBrokerStatus,
  type BrokerBuild,
} from "./broker/version.ts";

interface BrokerReceipt {
  status: "ok" | "updated" | "unchanged" | "skipped" | "failed";
  detail: string;
  version?: string;
  previous_version?: string;
  commit?: string | undefined;
  pid?: number;
}

function idleBroker(): BrokerReceipt {
  return { status: "skipped", detail: "No running Intercom broker." };
}

async function inspectBroker(): Promise<BrokerReceipt> {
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
  const { version, commit, pid } = await readBrokerStatus(2000);
  return {
    status: "ok",
    detail: "Intercom broker is running the installed build.",
    version,
    commit,
    pid,
  };
}

function upgradeBroker(): BrokerReceipt {
  const output = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "broker/broker.js"), "--upgrade"],
    {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 20_000,
    },
  );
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

async function activateBroker(
  target: BrokerBuild,
  check: boolean,
  strict: boolean,
): Promise<BrokerReceipt> {
  try {
    const receipt = check ? await inspectBroker() : upgradeBroker();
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
  const broker = await activateBroker(target, values.check, values.strict);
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
