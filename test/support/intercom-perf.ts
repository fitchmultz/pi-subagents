import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import type { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { isBrokerRunning } from "../../src/pi-intercom/broker/spawn.ts";
import { loadConfig, type IntercomConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { waitFor } from "./native-readiness.ts";
import { createNativeSessionFixture, type NativeSessionFixture } from "./native-session.ts";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const BROKER_ENTRY = path.join(REPO_ROOT, "src/pi-intercom/broker/broker.ts");

const SCRATCH_ROOT = "/Volumes/Scratch";

function scratchBase(): string {
  return fs.existsSync(SCRATCH_ROOT) ? SCRATCH_ROOT : os.tmpdir();
}

export function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(scratchBase(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function isolateRuntimeDir(t: TestContext): string {
  const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
  const runtimeDir = makeTempDir(t, "ic-");
  process.env["PI_INTERCOM_RUNTIME_DIR"] = runtimeDir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env["PI_INTERCOM_RUNTIME_DIR"];
    } else {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
    }
  });
  return runtimeDir;
}

export async function startIsolatedBroker(
  t: TestContext,
  runtimeDir = isolateRuntimeDir(t),
): Promise<{
  readonly runtimeDir: string;
  readonly child: ChildProcess;
}> {
  const child = spawn(process.execPath, [BROKER_ENTRY], {
    env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  await waitFor(async () => await isBrokerRunning(), "isolated perf broker listening");
  return { runtimeDir, child };
}

export function registerDisconnect(t: TestContext, client: IntercomClient): void {
  client.on("error", () => undefined);
  t.after(async () => {
    await client.disconnect().catch(() => {
      // Ignore cleanup errors for already-closed test clients.
    });
  });
}

export function installCountingWrapper(
  t: TestContext,
  dir: string,
  binary: string,
  failOnce?: string,
): () => number {
  const realBin = execFileSync("which", [binary], { encoding: "utf8" }).trim();
  const failure =
    failOnce === undefined
      ? ""
      : `if [ -f ${JSON.stringify(failOnce)} ]; then
  IFS= read -r command < ${JSON.stringify(failOnce)}
  if [ -z "$command" ] || [ "$command" = "$3" ]; then
    rm ${JSON.stringify(failOnce)}
    exit 128
  fi
fi\n`;
  const logFile = path.join(dir, `${binary}-calls.log`);
  const fakeBin = path.join(dir, `bin-${binary}`);
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, binary),
    `#!/bin/sh\nprintf '1\\n' >> ${JSON.stringify(logFile)}\n${failure}exec ${JSON.stringify(realBin)} "$@"\n`,
    { mode: 0o755 },
  );
  const previousPath = process.env["PATH"];
  process.env["PATH"] = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = previousPath;
    }
  });
  return () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
}

export async function connectionFixture(
  t: TestContext,
  cwd: string,
  wake: ConstructorParameters<typeof IntercomConnection>[2]["wake"] = async () => ({
    status: "failed",
    reason: "unused",
  }),
): Promise<{
  readonly native: NativeSessionFixture;
  readonly lifecycle: IntercomLifecycle;
  readonly connection: IntercomConnection;
  readonly reporter: BackgroundReporter;
  readonly config: IntercomConfig;
  readonly generation: number;
}> {
  let piRef: ExtensionAPI | undefined;
  const native = await createNativeSessionFixture({
    cwd,
    agentDir: getPiAgentDir(),
    configure: (pi) => {
      piRef = pi;
    },
  });
  assert.ok(piRef);

  const config = loadConfig();
  const lifecycle = new IntercomLifecycle(piRef, config);
  const reporter = new BackgroundReporter(() => lifecycle.live());
  const connection = new IntercomConnection(
    lifecycle,
    config,
    {
      receipt: () => ({ error: "receipt_not_found" }),
      incoming: async () => undefined,
      parkedHistory: async () => undefined,
      wake,
    },
    reporter,
  );
  t.after(async () => {
    try {
      await connection.shutdown();
    } finally {
      await native.dispose();
    }
  });

  const generation = lifecycle.start(native.context);
  assert.equal(generation, 1);
  return { native, lifecycle, connection, reporter, config, generation };
}
