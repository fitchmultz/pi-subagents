import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { findPackageJSON } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { arr, compile, int, nullable, num, obj, opt, str } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
assert.notEqual(manifest, undefined);
export const sdk = process.env.PI_SINGLE_AGENT_TEST_SDK ?? path.dirname(manifest ?? "");
const brokers = new Map<
  string,
  { child: ChildProcess; exited: Promise<void>; output: () => string }
>();
const brokerValidator = compile(
  obj({ pid: int(), sessionId: str({ minLength: 1 }) }, { open: true }),
);
const pidValidator = compile(obj({ pid: int() }, { open: true }));
export const crashEvidenceValidator = compile(
  obj(
    { entries: arr(obj({ type: str(), customType: opt(str()) }, { open: true })) },
    { open: true },
  ),
);
export const shellFamilyValidator = compile(obj({ pid: int(), descendant: int() }, { open: true }));
export const claimValidator = compile(obj({ token: str() }, { open: true }));
export const exitStatusValidator = compile(
  obj({ code: nullable(int()), signal: nullable(str()) }, { open: true }),
);
export const endedAtValidator = compile(obj({ endedAt: num() }, { open: true }));
export async function nativeRoot(prefix: string): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  brokers.set(root, { child, exited, output: () => output });
  try {
    await until(() => {
      assert.equal(failure, undefined, output);
      assert.equal(child.exitCode, null, output);
      assert.equal(child.signalCode, null, output);
      return registration !== undefined;
    }, "owned broker keeper registers before native phases");
    assertValid(brokerValidator, registration);
    assert.equal(registration.pid, child.pid);
    assertBroker(root);
    return root;
  } catch (error) {
    if (child.pid !== undefined) {
      child.kill("SIGTERM");
      await exited;
    }
    brokers.delete(root);
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
function assertBroker(root: string): void {
  const owner = brokers.get(root);
  assert.ok(owner, "native root owns its broker");
  assert.equal(owner.child.exitCode, null, owner.output());
  assert.equal(owner.child.signalCode, null, owner.output());
  assert.equal(
    Number.parseInt(fs.readFileSync(path.join(root, "ic/broker.pid"), "utf8"), 10),
    owner.child.pid,
    "native phases keep the root's registered broker",
  );
}
async function stopBroker(root: string): Promise<void> {
  const owner = brokers.get(root);
  assert.ok(owner, "native root retains its broker until cleanup");
  try {
    if (owner.child.connected) {
      owner.child.disconnect();
    }
    await owner.exited;
    assert.equal(owner.child.exitCode, 0, owner.output());
    assert.equal(owner.child.signalCode, null, owner.output());
  } finally {
    brokers.delete(root);
  }
}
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
  sessionFile: string;
  childPid: number;
  bystanderPid?: number;
} {
  const value: unknown = JSON.parse(fs.readFileSync(path.join(root, "seed.json"), "utf8"));
  assertValid(seedValidator, value);
  return value;
}
export function run(root: string, phase: string, killed = false): string {
  assertBroker(root);
  const result = spawnSync(
    process.execPath,
    [path.join(repo, "test/fixtures/single-agent-parent.mjs"), root, repo, sdk, phase],
    { cwd: repo, encoding: "utf8", timeout: 35000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(result.error, undefined, `${phase}: ${result.error?.message ?? ""}`);
  assert.equal(
    result.signal,
    killed ? "SIGKILL" : null,
    `${phase}: ${result.stderr}\n${result.stdout}`,
  );
  assert.equal(result.status, killed ? null : 0, `${phase}: ${result.stderr}\n${result.stdout}`);
  assertBroker(root);
  if (["command-polling", "usage", "thinking", "background-stop"].includes(phase)) {
    console.log(result.stdout.trim());
  }
  return result.stderr;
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
        process.kill(-value.pid, "SIGKILL");
      }
    }
  }
}
export async function cleanup(root: string): Promise<void> {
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
    try {
      for (const pid of pids) {
        if (!dead(pid)) {
          process.kill(-pid, "SIGKILL");
        }
      }
      stopShells(root);
      await until(() => pids.every(dead), "native actors are joined before broker teardown");
    } finally {
      await stopBroker(root);
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
