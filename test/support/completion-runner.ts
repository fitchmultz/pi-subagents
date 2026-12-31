import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { enqueue, ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import { waitForOwnerExit } from "../../src/pi-intercom/broker/spawn.ts";
import { usageLaunch } from "./agent-launch.ts";
import { waitForResult } from "./agent-runner.ts";
import { record } from "./assertions.ts";
import { deferCleanup, killIfPresent, removeTempDir } from "./cleanup.ts";

interface CompletionRunnerExtensionPaths {
  readonly piAiUrl: string;
  readonly workDir: string;
  readonly controlDir: string;
  readonly owner: string;
}

interface CompletionRunnerOptions {
  readonly prefix: string;
  readonly provider: string;
  readonly prompt: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly extension: (paths: CompletionRunnerExtensionPaths) => string;
}

interface CompletionRunner {
  readonly workDir: string;
  readonly base: string;
  readonly firstId: string;
  readonly firstDir: string;
  readonly token: string;
  readonly launch: Launch;
  readonly child: ChildProcess;
  readonly stderr: () => string;
  readonly controlPath: (name: string) => string;
  readonly waitForFile: (file: string, label: string, timeout?: number) => Promise<void>;
  readonly waitForResult: (id: string, timeout?: number) => Promise<Result>;
  readonly waitForExit: (timeout?: number) => Promise<void>;
  readonly outputOf: (id: string) => string;
  readonly shutdownErrors: () => string[];
}

function cleanupCompletionRunner(
  t: TestContext,
  child: ChildProcess,
  workDir: string,
  runtimeDir: string,
): void {
  deferCleanup(t, () => removeTempDir(`${runtimeDir}-agents`));
  deferCleanup(t, () => removeTempDir(runtimeDir));
  deferCleanup(t, () => removeTempDir(workDir));
  deferCleanup(t, async () => {
    const broker = readBrokerOwner(path.join(runtimeDir, "broker.pid"));
    if (broker.kind === "live") {
      killIfPresent(broker.pid);
      assert.ok(await waitForOwnerExit(broker, 5000), "fixture broker did not exit");
    }
  });
  deferCleanup(t, async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });
}

export function startCompletionRunner(
  t: TestContext,
  options: CompletionRunnerOptions,
): CompletionRunner {
  const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
  const sdk = fs.realpathSync(packageRoot());
  const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `runner-${options.prefix}-`));
  const agentDir = path.join(workDir, "agent-dir");
  const cwd = path.join(workDir, "cwd");
  const controlDir = path.join(workDir, "control");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });

  const owner = `owner-${options.prefix}`;
  const base = ownerDirectory(agentDir, owner);
  const firstId = `run-${options.prefix}-first`;
  const firstDir = runDirectory(base, firstId);
  const token = `tok-${options.prefix}`;
  const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
  fs.writeFileSync(fixtureFile, options.extension({ piAiUrl, workDir, controlDir, owner }));
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [fixtureFile],
      compaction: { enabled: false },
      retry: { enabled: false },
      ...options.settings,
    }),
  );

  const sessionFile = path.join(firstDir, "child.jsonl");
  fs.mkdirSync(firstDir, { recursive: true });
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: `gen-${options.prefix}`,
    attached: true,
  });
  const launch: Launch = {
    ...usageLaunch(sessionFile),
    id: firstId,
    rootId: firstId,
    owner,
    cwd,
    agentDir,
    sdk,
    entry: runtimeEntry(),
    trusted: true,
    provider: options.provider,
    model: "m1",
    prompt: options.prompt,
  };
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: launch.sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
  );
  write(path.join(firstDir, "launch.json"), launch);
  enqueue(base, launch, { action: "run" });

  const runtimeDir = fs.mkdtempSync(
    path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
  );
  const child = spawn(process.execPath, [runnerPath, base, firstId, token, firstId], {
    cwd,
    env: {
      ...childEnvironment(launch),
      PI_INTERCOM_RUNTIME_DIR: runtimeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  cleanupCompletionRunner(t, child, workDir, runtimeDir);

  return {
    workDir,
    base,
    firstId,
    firstDir,
    token,
    launch,
    child,
    stderr: () => stderr,
    controlPath: (name) => path.join(controlDir, name),
    waitForFile: (file, label, timeout = 15_000) =>
      t.waitFor(
        () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
        { timeout },
      ),
    waitForResult: async (id, timeout = 15_000) => {
      try {
        return await waitForResult(base, id, timeout);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        assert.fail(`${detail}: ${stderr}`);
      }
    },
    waitForExit: async (timeout = 10_000) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        await once(child, "exit", { signal: AbortSignal.timeout(timeout) });
      } catch (error) {
        const detail =
          error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
            ? `runner did not exit within ${timeout}ms`
            : `runner exit failed (${error instanceof Error ? error.message : String(error)})`;
        assert.fail(`${detail}: ${stderr}`);
      }
    },
    outputOf: (id) => fs.readFileSync(path.join(runDirectory(base, id), "output.txt"), "utf8"),
    shutdownErrors: () => {
      const shutdown = record(
        JSON.parse(fs.readFileSync(path.join(firstDir, `shutdown-${token}.json`), "utf8")),
      );
      assert.ok(Array.isArray(shutdown["errors"]), "shutdown record must contain observed errors");
      const errors: string[] = [];
      for (const item of shutdown["errors"]) {
        assert.ok(typeof item === "string", "shutdown error must be a string");
        errors.push(item);
      }
      return errors;
    },
  };
}
