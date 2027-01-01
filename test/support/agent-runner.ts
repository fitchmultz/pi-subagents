import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { resultSchema, type Launch, type Result } from "../../src/agent/contracts.ts";
import { runtimeEntry } from "../../src/agent/host.ts";
import { ensureActor, ownIdentity } from "../../src/agent/process.ts";
import type { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { stopChildren } from "../../src/agent/shutdown.ts";
import { enqueue, ownerDirectory, read, runDirectory, write } from "../../src/agent/storage.ts";
import { array, text, textAt } from "./assertions.ts";
import { deferCleanup } from "./cleanup.ts";
import { loadNativeAI } from "./native-host.ts";
import { waitFor } from "./native-readiness.ts";

export const runnerSdk = path.dirname(
  text(findPackageJSON(import.meta.resolve("@earendil-works/pi-coding-agent"))),
);

export interface RunnerChildPaths {
  readonly root: string;
  readonly cwd: string;
  readonly target: string;
  readonly agentDir: string;
}

export interface RunnerChildOptions {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly thinking?: Launch["thinking"];
  readonly readOnly?: boolean;
  readonly trusted?: boolean;
  readonly owner?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly prepare?: (paths: RunnerChildPaths) => void | Promise<void>;
  readonly waitForCompletion?: boolean;
}

export interface RunnerChild extends RunnerChildPaths {
  readonly base: string;
  readonly owner: string;
  readonly launch: Launch;
  readonly ownerCtx: Parameters<typeof executeOwnerRuns>[0];
}

export function runnerPromptText({ content }: { readonly content?: unknown }): string {
  if (typeof content === "string") {
    return content;
  }
  assert.equal(array(content).length, 1, "Expected one text content block");
  return textAt(content);
}

export async function assertRunnerProviderPrompts(
  { owner, sdk }: Pick<Launch, "owner" | "sdk">,
  messages: readonly Record<string, unknown>[],
  prompts: readonly string[],
  label: string,
): Promise<void> {
  // Detect native attribution without using the native projector to generate expectations.
  const projectsOrigins = "projectUserMessage" in (await loadNativeAI(sdk));
  assert.deepEqual(
    messages.filter((message) => message["role"] === "user").map(runnerPromptText),
    prompts.map((prompt) => (projectsOrigins ? `[parent:${owner}] ${prompt} [/parent]` : prompt)),
    label,
  );
}

export function resultPath(base: string, id: string): string {
  return path.join(runDirectory(base, id), "result.json");
}

export async function waitForResult(base: string, id: string, timeoutMs = 15_000): Promise<Result> {
  let result: Result | undefined;
  await waitFor(
    () => {
      result = read(resultPath(base, id), resultSchema);
      return result !== undefined;
    },
    `result for ${id}`,
    timeoutMs,
  );
  assert.ok(result !== undefined);
  return result;
}

export async function waitForCompleted(
  base: string,
  id: string,
  timeoutMs = 15_000,
): Promise<Result> {
  const result = await waitForResult(base, id, timeoutMs);
  assert.equal(result.status, "completed", result.error);
  return result;
}

export async function startRunnerChild(
  t: TestContext,
  options: RunnerChildOptions,
): Promise<RunnerChild> {
  const fixture = fs.mkdtempDisposableSync(path.join(tmpdir(), "agent-runner-"));
  deferCleanup(t, () => fixture.remove());
  const root = fs.realpathSync(fixture.path);
  const cwd = path.join(root, "original");
  const target = path.join(root, "target");
  const agentDir = path.join(root, "agent");
  for (const dir of [cwd, target, agentDir]) {
    fs.mkdirSync(dir);
  }
  write(path.join(agentDir, "settings.json"), {
    defaultProjectTrust: "always",
    retry: { enabled: false },
    compaction: { enabled: false },
    ...options.settings,
  });
  await options.prepare?.({ root, cwd, target, agentDir });

  const owner = options.owner ?? "runner-owner";
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  publishAttachment(base, ownIdentity(), randomUUID(), false);
  deferCleanup(t, () => stopChildren(base, owner, (message) => assert.fail(message)));
  const id = randomUUID();
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { mode: 0o700 });
  const manager = SessionManager.create(cwd, dir);
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile !== undefined);
  write(sessionFile, manager.getHeader());
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd,
    agentDir,
    sdk: runnerSdk,
    entry: runtimeEntry(),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: options.prompt,
    context: "fresh",
    provider: options.provider,
    model: options.model,
    thinking: options.thinking ?? "low",
    trusted: options.trusted ?? true,
    ...(options.readOnly === true ? { readOnly: true } : {}),
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch, true);
  enqueue(base, launch, { action: "run" });
  await ensureActor(base, launch);
  if (options.waitForCompletion === true) {
    await waitForCompleted(base, id);
  }
  const ownerCtx: Parameters<typeof executeOwnerRuns>[0] = {
    base,
    owner,
    shutdown: new AbortController().signal,
    executionCwd: () => cwd,
    scanCompletions: () => undefined,
    report: (message: string) => assert.fail(message),
  };
  return { root, base, cwd, target, agentDir, owner, launch, ownerCtx };
}
