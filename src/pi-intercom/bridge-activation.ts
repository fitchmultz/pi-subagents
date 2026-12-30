import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, isRecord, isUnknownArray } from "../shared/unknown.ts";
import { writeBridgeFile } from "./bridge-files.ts";
import {
  bridgeRelease,
  bridgeScript,
  pruneBridgeReleases,
  stageBridge,
  verifyRelease,
  type BridgeRelease,
} from "./bridge-release.ts";
import type { BrokerBuild } from "./broker/version.ts";

const label = "com.fitchmultz.pi-intercom-bridge";
const plist = join(homedir(), "Library/LaunchAgents", `${label}.plist`);
const domain = `gui/${String(process.getuid?.())}`;
const service = `${domain}/${label}`;

interface BridgeReceipt {
  status: "ok" | "updated" | "unchanged" | "skipped" | "failed";
  detail: string;
  version?: string | null;
  commit?: string | null;
  loaded_commit?: string | null;
  loaded_version?: string | null;
  release_dir?: string;
  previous_version?: string | null;
  previous_commit?: string | null;
  state?: string | null;
  pid?: number | null;
  pruned?: number;
}

interface Job {
  release: BridgeRelease | undefined;
  cwd: string | undefined;
  state: string | null;
  pid: number | null;
}

interface Agent {
  original: Buffer;
  mode: number;
  args: readonly string[];
  release: BridgeRelease;
  cwd: string | undefined;
}

function plutil(args: string[], input: Buffer): Buffer {
  return execFileSync("plutil", [...args, "-o", "-", "-"], { input, stdio: "pipe" });
}

function readAgent(): Agent {
  const original = fs.readFileSync(plist);
  const data: unknown = JSON.parse(plutil(["-convert", "json"], original).toString());
  const args = isRecord(data) ? data["ProgramArguments"] : undefined;
  if (!isUnknownArray(args) || !args.every((arg) => typeof arg === "string")) {
    throw new Error(`Missing ProgramArguments in ${plist}.`);
  }
  const script = bridgeScript(args);
  if (script === undefined) {
    throw new Error(`Cannot find the Intercom bridge script in ${plist}.`);
  }
  const cwd =
    isRecord(data) && typeof data["WorkingDirectory"] === "string"
      ? data["WorkingDirectory"]
      : undefined;
  return {
    original,
    mode: fs.statSync(plist).mode & 0o777,
    args,
    release: bridgeRelease(script),
    cwd,
  };
}

function launchctl(args: string[], timeout: number) {
  const result = spawnSync("launchctl", args, { encoding: "utf8", stdio: "pipe", timeout });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status,
    stdout: result.stdout,
    detail: (result.stderr === "" ? result.stdout : result.stderr).trim(),
  };
}

function inspectJob(strict: boolean): Job | undefined {
  const { status, stdout, detail } = launchctl(["print", service], 10_000);
  if (status !== 0) {
    if (strict && status !== 3 && status !== 113) {
      throw new Error(`Cannot inspect the Intercom bridge: ${detail}`);
    }
    return;
  }
  return parseJob(stdout);
}

function parseJob(stdout: string): Job {
  const lines = stdout.split("\n").map((line) => line.trim());
  const start = lines.indexOf("arguments = {");
  const end = lines.indexOf("}", start + 1);
  const args = start === -1 || end === -1 ? [] : lines.slice(start + 1, end);
  const script = bridgeScript(args);
  const pid = lines.find((line) => /^pid = \d+$/.test(line));
  return {
    release: script === undefined ? undefined : bridgeRelease(script),
    cwd: lines
      .find((line) => line.startsWith("working directory = "))
      ?.slice("working directory = ".length),
    state: lines.find((line) => line.startsWith("state = "))?.slice("state = ".length) ?? null,
    pid: pid === undefined ? null : Number(pid.slice(6)),
  };
}

function sameRelease(loaded: BridgeRelease | undefined, release: BridgeRelease): boolean {
  return (
    loaded?.script === release.script &&
    loaded.commit === release.commit &&
    loaded.version === release.version
  );
}

function matches(
  job: Job | undefined,
  release: BridgeRelease,
  cwd: string | undefined,
): job is Job {
  if (
    job?.state !== "running" ||
    job.pid === null ||
    job.pid <= 0 ||
    (cwd !== undefined && job.cwd !== cwd) ||
    !sameRelease(job.release, release)
  ) {
    return false;
  }
  try {
    process.kill(job.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reload(release: BridgeRelease, cwd: string | undefined): Promise<Job> {
  const bootout = launchctl(["bootout", "--wait", service], 45_000);
  for (let attempt = 1; ; attempt++) {
    const result = launchctl(["bootstrap", domain, plist], 15_000);
    if (result.status === 0) {
      break;
    }
    if (attempt === 5) {
      throw new Error(
        `Intercom bridge bootstrap failed: ${result.detail} ${bootout.detail}`.trim(),
      );
    }
    await delay(250);
  }
  // Bootstrap returns before launchd has necessarily spawned the new process.
  for (let attempt = 0; attempt < 10; attempt++) {
    const job = inspectJob(false);
    if (matches(job, release, cwd)) {
      return job;
    }
    await delay(200);
  }
  throw new Error(`Intercom bridge is not running ${release.script} after bootstrap.`);
}

function executable(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function joinWithoutCollapse(cwd: string, target: string): string {
  if (isAbsolute(target)) {
    return target;
  }
  return cwd.endsWith(sep) ? `${cwd}${target}` : `${cwd}${sep}${target}`;
}

function effectiveCwd(agent: Agent): string {
  const { cwd } = agent;
  if (cwd === undefined || cwd.length === 0) {
    return "/";
  }
  return isAbsolute(cwd) ? cwd : joinWithoutCollapse("/", cwd);
}

function resolveOptionPath(cwd: string, target: string): string {
  return isAbsolute(target) ? target : resolve(cwd, target);
}

function resolvedNodePath(agent: Agent): string | undefined {
  const [node] = agent.args;
  if (node === undefined || node === agent.release.script || !node.includes("/")) {
    return undefined;
  }
  return joinWithoutCollapse(effectiveCwd(agent), node);
}

function staleNodePath(agent: Agent): boolean {
  const node = resolvedNodePath(agent);
  return node !== undefined && !executable(node);
}

function nodeForAgent(agent: Agent): string {
  const node = resolvedNodePath(agent);
  return node !== undefined && executable(node) ? node : process.execPath;
}

function replacementArgs(agent: Agent, script: string): string[] {
  const index = agent.args.indexOf(agent.release.script);
  const cwd = effectiveCwd(agent);
  const resolvedNode = resolvedNodePath(agent);
  const staleNode = resolvedNode !== undefined && !executable(resolvedNode);
  return agent.args.map((arg, i) => {
    if (i === index) {
      return script;
    }
    if (i === 0) {
      if (staleNode) {
        return process.execPath;
      }
      return resolvedNode ?? arg;
    }
    if (i < index) {
      return arg;
    }
    // The bridge resolves these paths against its launch directory, not its script.
    const previous = agent.args[i - 1];
    if (previous === "--config" || previous === "--audit") {
      return resolveOptionPath(cwd, arg);
    }
    const prefix = /^--(?:config|audit)=/.exec(arg)?.[0];
    return prefix === undefined ? arg : prefix + resolveOptionPath(cwd, arg.slice(prefix.length));
  });
}

async function replaceAgent(agent: Agent, release: BridgeRelease): Promise<Job> {
  const cwd = resolve(dirname(release.script), "../..");
  const args = replacementArgs(agent, release.script);
  const updated = plutil(
    ["-replace", "ProgramArguments", "-json", JSON.stringify(args)],
    agent.original,
  );
  const bytes = plutil(["-replace", "WorkingDirectory", "-string", cwd], updated);
  let reloadAttempted = false;
  try {
    writeBridgeFile(plist, bytes, agent.mode);
    reloadAttempted = true;
    return await reload(release, cwd);
  } catch (error) {
    try {
      writeBridgeFile(plist, agent.original, agent.mode);
      if (reloadAttempted && !staleNodePath(agent) && fs.existsSync(agent.release.script)) {
        await reload(agent.release, agent.cwd);
      }
    } catch (rollback) {
      throw new Error(
        `${errorMessage(error)} (Intercom bridge rollback failed: ${errorMessage(rollback)})`,
        { cause: rollback },
      );
    }
    throw error;
  }
}

function jobFields(job: Job | undefined) {
  if (!job) {
    return { state: null, pid: null };
  }
  return {
    state: job.state,
    pid: job.pid,
    loaded_commit: job.release?.commit ?? null,
    loaded_version: job.release?.version ?? null,
  };
}

function pinProblem(agent: Agent, target: BrokerBuild): string | undefined {
  const { release } = agent;
  const { version, commit } = target;
  if (commit === undefined || release.version !== version || release.commit !== commit) {
    return "Intercom bridge pin does not match the installed build.";
  }
  if (staleNodePath(agent)) {
    return "Intercom bridge Node executable path is not executable.";
  }
  try {
    const verified = verifyRelease(release.release_dir, { version, commit }, nodeForAgent(agent));
    return verified.script === release.script
      ? undefined
      : "Intercom bridge script does not match the release.";
  } catch (error) {
    // A surviving process can hide a broken install until its next restart.
    return `Intercom bridge release verification failed: ${errorMessage(error)}`;
  }
}

function checkBridge(agent: Agent, target: BrokerBuild, strict: boolean): BridgeReceipt {
  const { version, commit, release_dir } = agent.release;
  const job = inspectJob(strict);
  const receipt = { version, commit, release_dir, ...jobFields(job) };
  const problem = pinProblem(agent, target);
  if (problem === undefined && matches(job, agent.release, agent.cwd)) {
    return { ...receipt, status: "ok", detail: "Intercom bridge is running the installed build." };
  }
  return {
    ...receipt,
    status: "failed",
    detail: problem ?? "Intercom bridge is not running the installed build.",
  };
}

function pruned(active: string): number {
  try {
    return pruneBridgeReleases(active);
  } catch {
    // A missing process inventory or busy release must not invalidate a verified activation.
    return 0;
  }
}

async function updateBridge(
  agent: Agent,
  target: BrokerBuild,
  strict: boolean,
): Promise<BridgeReceipt> {
  const current = agent.release;
  const { version, commit } = target;
  if (commit === undefined) {
    throw new Error("Cannot pin the Intercom bridge without an installed Git commit.");
  }
  const receipt: BridgeReceipt = {
    previous_version: current.version,
    previous_commit: current.commit,
    version,
    commit,
    status: "updated",
    detail: "Pinned and reloaded Intercom bridge LaunchAgent.",
  };
  try {
    let job;
    if (pinProblem(agent, target) === undefined) {
      receipt.release_dir = current.release_dir;
      job = inspectJob(strict);
      if (matches(job, current, agent.cwd)) {
        receipt.status = "unchanged";
        receipt.detail = "Intercom bridge already pinned and running.";
      } else {
        job = await reload(current, agent.cwd);
        receipt.detail = "Reloaded Intercom bridge LaunchAgent.";
      }
    } else {
      const release = stageBridge({ version, commit }, nodeForAgent(agent));
      receipt.release_dir = release.release_dir;
      job = await replaceAgent(agent, release);
    }
    return { ...receipt, ...jobFields(job), pruned: pruned(receipt.release_dir) };
  } catch (error) {
    return { ...receipt, status: "failed", detail: errorMessage(error) };
  }
}

export async function activateBridge(
  target: BrokerBuild,
  check: boolean,
  strict: boolean,
  disabled: boolean,
): Promise<BridgeReceipt> {
  if (disabled || process.platform !== "darwin" || !fs.existsSync(plist)) {
    return {
      status: "skipped",
      detail: disabled ? "Bridge disabled by --no-bridge." : "No Intercom bridge LaunchAgent.",
    };
  }
  try {
    const agent = readAgent();
    return check ? checkBridge(agent, target, strict) : await updateBridge(agent, target, strict);
  } catch (error) {
    return { status: "failed", detail: errorMessage(error) };
  }
}
