import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { findPackageJSON } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { killIfPresent } from "./cleanup.ts";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
assert.notEqual(manifest, undefined);
export const sdk = process.env["PI_SINGLE_AGENT_TEST_SDK"] ?? path.dirname(manifest ?? "");
const brokerValidator = compile(
  obj({ pid: int(), sessionId: str({ minLength: 1 }) }, { open: true }),
);
const pidValidator = compile(obj({ pid: int() }, { open: true }));

const seedValidator = compile(
  obj(
    {
      runId: str(),
      sessionId: str(),
      sessionFile: str(),
      childPid: int(),
      bystanderPid: opt(int()),
    },
    { open: true },
  ),
);
export function seed(root: string): {
  runId: string;
  sessionId: string;
  childPid: number;
  bystanderPid?: number | undefined;
} {
  const value: unknown = JSON.parse(fs.readFileSync(path.join(root, "seed.json"), "utf8"));
  assertValid(seedValidator, value);
  return value;
}

export async function runNativePhase(phase: string, timeoutMs?: number): Promise<string> {
  await using fixture = await nativeFixture();
  return fixture.run(phase, false, timeoutMs);
}

export async function nativeFixture(): Promise<
  AsyncDisposable & {
    readonly root: string;
    readonly run: (phase: string, killed?: boolean, timeoutMs?: number) => string;
  }
> {
  await using resources = new AsyncDisposableStack();
  const tempBase =
    process.env["PI_SUBAGENTS_TEST_SUITE_HOME"] ??
    (process.platform === "android" || process.platform === "win32" ? os.tmpdir() : "/tmp");
  const { path: root } = resources.use(fs.mkdtempDisposableSync(path.join(tempBase, "sa-")));
  const child = spawn(
    process.execPath,
    [path.join(repo, "test/fixtures/single-agent-broker.mjs"), root, repo],
    { cwd: repo, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let output = "";
  let registration: unknown;
  let failure: Error | undefined;
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.once("message", (message: unknown) => {
    registration = message;
  });
  child.once("error", (error) => {
    failure = error;
  });
  // With parent-initiated IPC disconnect, Node can emit exit without close.
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  let ready = false;
  resources.defer(async () => {
    if (!ready && child.pid !== undefined) {
      child.kill("SIGTERM");
    } else if (ready && child.connected) {
      child.disconnect();
    }
    if (child.pid !== undefined) {
      await exited;
    }
    if (ready) {
      assert.equal(child.exitCode, 0, output);
      assert.equal(child.signalCode, null, output);
    }
  });
  function assertBrokerAlive(): void {
    assert.equal(failure, undefined, output);
    assert.equal(child.exitCode, null, output);
    assert.equal(child.signalCode, null, output);
  }
  function assertBroker(): void {
    assertBrokerAlive();
    assert.equal(
      Number.parseInt(fs.readFileSync(path.join(root, "ic/broker.pid"), "utf8"), 10),
      child.pid,
      "native phases keep the root's registered broker",
    );
  }
  await until(() => {
    assertBrokerAlive();
    return registration !== undefined;
  }, "owned broker keeper registers before native phases");
  assertValid(brokerValidator, registration);
  assert.equal(registration.pid, child.pid);
  assertBroker();
  ready = true;
  resources.defer(() => cleanupActors(root));

  function run(phase: string, killed = false, timeoutMs = 55000): string {
    assertBroker();
    const result = spawnSync(
      process.execPath,
      [path.join(repo, "test/fixtures/single-agent-parent.mjs"), root, repo, sdk, phase],
      { cwd: repo, encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(result.error, undefined, `${phase}: ${result.error?.message ?? ""}`);
    assert.equal(
      result.signal,
      killed ? "SIGKILL" : null,
      `${phase}: ${result.stderr}\n${result.stdout}`,
    );
    assert.equal(result.status, killed ? null : 0, `${phase}: ${result.stderr}\n${result.stdout}`);
    assertBroker();
    if (["command-polling", "usage", "thinking", "background-stop"].includes(phase)) {
      console.log(result.stdout.trim());
    }
    return result.stderr;
  }

  const owned = resources.move();
  return { root, run, [Symbol.asyncDispose]: (): Promise<void> => owned.disposeAsync() };
}
export async function until(check: () => boolean, reason: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!check()) {
    assert.ok(Date.now() < deadline, reason);
    // Poll actual durable/native publication or process death, not a readiness sleep.
    await delay(20);
  }
}
export function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}
function signalable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function stopShells(root: string): void {
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (typeof file === "string" && file.includes("/shells/") && file.endsWith(".json")) {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
      assertValid(pidValidator, value);
      // Permission-denied claims name another user's process; never signal them.
      if (signalable(value.pid)) {
        killIfPresent(-value.pid);
      }
    }
  }
}
async function cleanupActors(root: string): Promise<void> {
  let pids: number[] = [];
  try {
    for (const name of [
      "first",
      "second",
      "queue",
      "queuesecond",
      "existing",
      "owned",
      "boundary",
      "replacement",
      "foreground",
      "gate",
      "publication",
      "job",
    ]) {
      fs.writeFileSync(path.join(root, `release-${name}`), "release");
    }
    const records = fs
      .readdirSync(root, { recursive: true })
      .filter(
        (file): file is string =>
          typeof file === "string" && file.endsWith("actor.lock/process.json"),
      );
    pids = records.map((file) => {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
      assertValid(pidValidator, value);
      return value.pid;
    });
    await until(
      () => pids.every(dead),
      "owned native actors must exit after main attachment is gone",
    );
  } finally {
    for (const pid of pids) {
      if (!dead(pid)) {
        killIfPresent(-pid);
      }
    }
    stopShells(root);
    await until(() => pids.every(dead), "native actors are joined before broker teardown");
  }
}
