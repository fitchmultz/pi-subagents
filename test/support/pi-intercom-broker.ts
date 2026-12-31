import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { waitFor } from "./native-readiness.ts";
import { text } from "./assertions.ts";
import { deferCleanup, removeTempDir, setTestEnv } from "./cleanup.ts";

export const entry = "src/pi-intercom/broker/broker.ts";

export const runNode = promisify(execFile);

export function pidPath(): string {
  return path.join(path.dirname(prepareBrokerSocketPath()), "broker.pid");
}

export function preloadFlags(script: string): string[] {
  return ["--import", `data:text/javascript,${encodeURIComponent(script)}`];
}

export function isolatedAgent(t: TestContext): void {
  const previousRuntime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  const directory = mkdtempSync(path.join(text(process.env["HOME"]), "broker-"));
  deferCleanup(t, () => removeTempDir(directory));
  const runtime = mkdtempSync(path.join(path.dirname(previousRuntime), "i"));
  deferCleanup(t, () => removeTempDir(runtime));
  setTestEnv(t, {
    PI_CODING_AGENT_DIR: directory,
    PI_INTERCOM_RUNTIME_DIR: runtime,
  });
}

export async function waitForBrokerOutput(child: ChildProcess, expected: string): Promise<void> {
  let stdout = "";
  let stderr = "";
  let failure: Error | undefined;
  const onStdout = (chunk: Buffer) => {
    stdout += chunk.toString();
  };
  const onStderr = (chunk: Buffer) => {
    stderr += chunk.toString();
  };
  const onError = (error: Error) => {
    failure = error;
  };
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    failure ??= new Error(
      `Broker exited (${String(code ?? signal)}) before ${expected}: ${stderr}`,
    );
  };
  child.once("error", onError);
  child.once("close", onClose);
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  try {
    await waitFor(() => {
      if (failure) {
        throw failure;
      }
      return stdout.includes(expected);
    }, expected);
  } finally {
    child.off("error", onError);
    child.off("close", onClose);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
  }
}

export async function startBroker(
  t: TestContext,
  brokerEntry = entry,
  flags: string[] = [],
): Promise<ChildProcess> {
  const broker = spawn(process.execPath, [...flags, brokerEntry], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  deferCleanup(t, async () => {
    if (broker.pid !== undefined && broker.exitCode === null && broker.signalCode === null) {
      const exited = once(broker, "exit");
      broker.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (broker.exitCode === null && broker.signalCode === null) {
          broker.kill("SIGKILL");
        }
      }, 5_000);
      killTimer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  });
  await waitForBrokerOutput(broker, "broker started");
  return broker;
}
