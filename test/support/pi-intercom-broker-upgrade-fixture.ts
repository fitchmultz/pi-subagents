import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { tempRootParent } from "../../scripts/fork-host.mjs";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { json, record, text } from "./assertions.ts";
import { deferCleanup, killIfPresent, setTestEnv } from "./cleanup.ts";
import { waitFor } from "./native-readiness.ts";
import {
  entry,
  pidPath,
  preloadFlags,
  runNode,
  waitForBrokerOutput,
} from "./pi-intercom-broker.ts";

export const currentVersion = text(json(readFileSync("package.json", "utf8"))["version"]);

export function isolateUpgrade(t: TestContext): string {
  const runtime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  const parent = path.basename(runtime) === "ic" ? tempRootParent() : path.dirname(runtime);
  const fixture = mkdtempDisposableSync(path.join(parent, "bu-"));
  deferCleanup(t, () => fixture.remove());
  const agent = path.join(fixture.path, "agent");
  mkdirSync(agent);
  setTestEnv(t, {
    HOME: fixture.path,
    PI_INTERCOM_RUNTIME_DIR: path.join(fixture.path, "ic"),
    PI_CODING_AGENT_DIR: agent,
  });
  return agent;
}

export async function checkoutBuild(): Promise<{
  readonly root: string;
  readonly version: string;
  readonly commit?: string;
}> {
  const root = process.cwd();
  if (!existsSync(".git")) {
    return { root, version: currentVersion };
  }
  const commit = (await runNode("git", ["rev-parse", "HEAD"])).stdout.trim();
  return { root, version: currentVersion, commit };
}

export function release(t: TestContext, version: string, commit?: string): string {
  const fixture = mkdtempDisposableSync(path.join(text(process.env["HOME"]), "release-"));
  deferCleanup(t, () => fixture.remove());
  const dir = fixture.path;
  let root = dir;
  if (commit !== undefined) {
    const staged = path.join(dir, `git-${version}-${commit}-20261220`);
    root = path.join(staged, "package");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(staged, ".git-commit"), `${commit}\n`);
  }
  cpSync("src", path.join(root, "src"), { recursive: true });
  symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", version }));
  return path.join(root, entry);
}

export function stopReplacement(t: TestContext, pid: number): void {
  const file = pidPath();
  deferCleanup(t, async () => {
    killIfPresent(pid, "SIGTERM");
    await waitFor(() => !existsSync(file), "replacement broker shutdown");
  });
}

export async function parkedPair(t: TestContext): Promise<{
  readonly reconnectMain: () => Promise<void>;
  readonly queue: () => Promise<string>;
  readonly resume: (expected: string) => Promise<void>;
}> {
  const root = "main-upgrade";
  const id = "child-upgrade";
  const main = new IntercomClient({ sendTimeoutMs: 12000 });
  const child = new IntercomClient();
  deferCleanup(t, async () => {
    await Promise.all([main.disconnect(), child.disconnect()]);
  });
  const session = { cwd: process.cwd(), model: "test", rootSessionId: root };
  const registration = { ...session, parentSessionId: root };
  await main.connect(session, root);
  await child.connect(registration, id);
  assert.equal(await child.park(), true);
  await child.disconnect();
  return {
    reconnectMain: async () => {
      await main.disconnect();
      await main.connect(session, root);
    },
    queue: async () => {
      const receipt = await main.send(id, { text: "retained mail" });
      assert.equal(receipt.queued, true);
      return receipt.id;
    },
    resume: async (expected: string) => {
      const received: unknown[] = [];
      child.on("message", (_sender: unknown, message: unknown) =>
        received.push(record(message)["id"]),
      );
      await child.connect(registration, id);
      assert.equal((await child.listSessions(id))[0]?.id, id); // Retained messages precede the reply.
      assert.deepEqual(received, [expected]);
      await child.disconnect();
    },
  };
}

export function brokerGate(
  t: TestContext,
  name: string,
): {
  readonly marker: string;
  readonly pause: string;
  readonly reached: () => Promise<void>;
  readonly resume: () => void;
} {
  const marker = path.join(text(process.env["PI_CODING_AGENT_DIR"]), name);
  const releasePath = `${marker}.release`;
  let resumed = false;
  deferCleanup(t, () => {
    if (!resumed && existsSync(marker)) {
      killIfPresent(Number(readFileSync(marker, "utf8")));
    }
  });
  return {
    marker,
    pause: `fs.writeFileSync(${JSON.stringify(`${marker}.tmp`)}, String(process.pid));
      fs.renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)});
      const until = Date.now() + 15000;
      const latch = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(${JSON.stringify(releasePath)})) {
        if (Date.now() >= until) throw new Error("broker test gate timed out");
        Atomics.wait(latch, 0, 0, 5);
      }`,
    reached: () => waitFor(() => existsSync(marker), name),
    resume: () => {
      writeFileSync(releasePath, "");
      resumed = true;
    },
  };
}

export function configureBrokerArgs(args: string[]): void {
  const configDir = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ brokerArgs: args }));
}

export function configuredUpgrade(
  args: string[],
  preload = "",
  timeout = 12_000,
): Promise<{ stdout: string; stderr: string }> {
  configureBrokerArgs(args);
  const flags = preload === "" ? [] : preloadFlags(preload);
  const upgrade = runNode(process.execPath, [...flags, entry, "--upgrade"], {
    timeout,
    killSignal: "SIGKILL",
  });
  void upgrade.catch(() => undefined);
  return upgrade;
}

export function observeClaimRead(lock: string, condition: string, action: string): string {
  return `const open = fs.openSync;
    fs.openSync = (...args) => {
      if (args[0] === ${JSON.stringify(lock)} && (${condition})) { ${action} }
      return open(...args);
    }; syncBuiltinESMExports();`;
}

type BrokerFrame =
  | "ready_to_commit"
  | "publication_ack"
  | "broker_status_request"
  | "broker_status_reply";

export function brokerFrameMatcher(frame: BrokerFrame): string {
  let pidCheck = "";
  if (frame === "broker_status_reply") {
    pidCheck = " && message.pid === process.pid";
  } else if (frame === "broker_status_request") {
    pidCheck = " && message.pid === undefined";
  }
  const type = pidCheck === "" ? frame : "broker_status";
  return `(frame) => {
    if (!Buffer.isBuffer(frame) || frame.length <= 4 || frame.readUInt32BE(0) !== frame.length - 4) {
      return false;
    }
    let message;
    try {
      message = JSON.parse(frame.toString('utf8', 4));
    } catch {
      return false;
    }
    return message?.type === ${JSON.stringify(type)}${pidCheck};
  }`;
}

export function beforeBrokerFrame(frame: BrokerFrame, action: string): string {
  return `import { Socket } from 'node:net';
    const matchesFrame = ${brokerFrameMatcher(frame)};
    const write = Socket.prototype.write;
    Socket.prototype.write = function(frame, ...args) {
      if (matchesFrame(frame)) {
        ${action}
      }
      return write.call(this, frame, ...args);
    };`;
}

// Suspend a real candidate after importing the snapshot, immediately before its commit request.
export async function holdCandidate(
  t: TestContext,
  candidate: string,
  previous: { readonly pid?: number | undefined },
  recovery = "",
): Promise<{
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<unknown[]>;
  readonly resume: () => void;
}> {
  const preload = `${recovery}
    import { readFileSync, writeSync } from 'node:fs';
    ${beforeBrokerFrame("ready_to_commit", "writeSync(1, 'ready_to_commit\\n'); readFileSync(0);")}`;
  const child = spawn(
    process.execPath,
    [...preloadFlags(preload), candidate, "--replace-pid", String(previous.pid)],
    { detached: true, stdio: "pipe" },
  );
  deferCleanup(t, async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  });
  await waitForBrokerOutput(child, "ready_to_commit");
  return {
    child,
    exited: once(child, "exit"),
    resume: () => {
      child.stdin.end();
    },
  };
}
