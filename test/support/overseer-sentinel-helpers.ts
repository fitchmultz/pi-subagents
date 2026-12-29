import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { escalationSchema, type Escalation, type Launch } from "../../src/agent/contracts.ts";
import { OverseerController } from "../../src/agent/overseer.ts";
import type { SteerCommand } from "../../src/agent/overseer-pause.ts";
import { OverseerSentinel } from "../../src/agent/overseer-sentinel.ts";
import type { SkepticModelRegistry } from "../../src/agent/overseer-skeptic.ts";
import { read, runDirectory, write } from "../../src/agent/storage.ts";
import { waitFor } from "./native-readiness.ts";
import { createNativeSessionFixture } from "./native-session.ts";

let gitRepoTemplate: string | undefined;

function getGitRepoTemplate(): string {
  if (gitRepoTemplate !== undefined && fs.existsSync(gitRepoTemplate)) {
    return gitRepoTemplate;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-template-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  gitRepoTemplate = dir;
  process.once("exit", () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function initGitRepo(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(getGitRepoTemplate(), dir, { recursive: true });
  return dir;
}

export function makeModel(provider: string, id: string, reasoning = true): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: "http://127.0.0.1",
    reasoning,
    input: ["text"],
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

export function fakeAssistant(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: Date.now(),
  };
}

export function makeLaunch(base: string, cwd: string, overrides: Partial<Launch> = {}): Launch {
  const id = overrides.id ?? "run-1";
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true });
  return {
    version: 1,
    id,
    rootId: id,
    owner: "owner-1",
    cwd,
    agentDir: path.join(base, "agent-dir"),
    sdk: "/tmp/sdk",
    entry: "/tmp/entry.js",
    sessionFile: path.join(dir, "session.jsonl"),
    sessionId: "sess-1",
    prompt: "Fix recovery checkpoint fallback",
    context: "fresh",
    provider: "google",
    model: "gemini-4-neon",
    thinking: "low",
    trusted: true,
    overseer: { enabled: true, judge: "auto" },
    createdAt: Date.now(),
    ...overrides,
  };
}

export function makeStreamRegistry(
  models: readonly Model<Api>[],
  responder: (
    model: Model<Api>,
    userPrompt: string,
    signal?: AbortSignal,
  ) => Promise<AssistantMessage>,
): SkepticModelRegistry {
  return {
    getAvailable: () => models,
    find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
    streamSimple: (model, context, options) => {
      const text = context.messages
        .map(({ content }) => (typeof content === "string" ? content : ""))
        .join("\n\n");
      const promise = responder(model, text, options?.signal);
      return { result: () => promise };
    },
  };
}

export function finding(
  file: string,
  excerpt: string,
  blocking = true,
): { kind: string; file: string; excerpt: string; why: string; blocking: boolean } {
  return { kind: "bug", file, excerpt, why: "Review this change.", blocking };
}

export const emptyBoundaryContext = {
  pendingMessages: [],
  contextEntries: [],
  contextMessages: [],
  llmMessages: [],
  canContinue: false,
};

export function makeTurnEvent(toolName: string, toolCallId = "t1"): TurnEndEvent {
  return {
    type: "turn_end",
    turnIndex: 0,
    message: fakeAssistant("ran tool"),
    messageEntryId: "m1",
    toolResultEntryIds: ["tr1"],
    toolResults: [
      {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1,
      },
    ],
    entries: [],
    continue: false,
    outcome: "completed",
    context: emptyBoundaryContext,
  };
}

export function toolReceipt(
  toolName: string,
  input: Record<string, unknown>,
): {
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: [];
  details: undefined;
  isError: boolean;
} {
  return {
    type: "tool_result" as const,
    toolName,
    toolCallId: "t1",
    input,
    content: [],
    details: undefined,
    isError: false,
  };
}

export const settleEvent = {
  type: "agent_before_settle" as const,
  outcome: "completed" as const,
  entries: [],
  continue: false,
  context: emptyBoundaryContext,
};

async function startSentinelFixture(
  t: TestContext,
  cwd: string,
  options: Partial<Launch> & {
    initiallyOff?: boolean;
    admitPending?: () => void;
    queueCorrections?: (commands: readonly SteerCommand[]) => void;
    hasActiveBackgroundWork?: () => Promise<boolean>;
  } = {},
) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-"));
  const { initiallyOff, admitPending, queueCorrections, hasActiveBackgroundWork, ...overrides } =
    options;
  const launch = makeLaunch(base, cwd, overrides);
  if (initiallyOff === true) {
    delete launch.overseer;
  }
  const stop = new AbortController();
  const sentinel = new OverseerSentinel({
    base,
    signal: stop.signal,
    activeLaunch: () => launch,
    activeRunBaseline: () => new Set<string>(),
    ...(hasActiveBackgroundWork === undefined ? {} : { hasActiveBackgroundWork }),
    isStopping: () => stop.signal.aborted,
    ...(admitPending === undefined ? {} : { admitPending }),
    queueCorrections: queueCorrections ?? (() => assert.fail("unexpected correction")),
  });
  const native = await createNativeSessionFixture({
    cwd,
    agentDir: base,
    configure: (pi) => sentinel.attach(pi),
  });
  t.after(async () => {
    stop.abort();
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await sentinel.enter(native.pi, native.context);
  const turnEnd = native.extensions[0]?.handlers.get("turn_end")?.[0];
  const beforeSettle = native.extensions[0]?.handlers.get("agent_before_settle")?.[0];
  const toolResult = native.extensions[0]?.handlers.get("tool_result")?.[0];
  assert.ok(turnEnd && beforeSettle && toolResult);
  return {
    base,
    launch,
    context: native.context,
    pi: native.pi,
    stop,
    sessionManager: native.session.sessionManager,
    sentinel,
    runner: native.session.extensionRunner,
    toolResult,
    changedFiles: (directory: string): Promise<string[] | undefined> =>
      sentinel.changedFiles(native.pi, { ...native.context, cwd: directory }),
    turnEnd,
    beforeSettle,
    escFile: path.join(runDirectory(base, launch.id), "escalation.json"),
  };
}

export type SentinelFixture = Awaited<ReturnType<typeof startSentinelFixture>>;

export const startSentinel: typeof startSentinelFixture = startSentinelFixture;

export function sendTool(
  fixture: Pick<SentinelFixture, "context" | "toolResult">,
  cwd: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  return fixture.toolResult(toolReceipt(toolName, input), { ...fixture.context, cwd });
}

export function captureReviewPrompts(
  context: Awaited<ReturnType<typeof startSentinel>>["context"],
  findings: (prompt: string) => ReturnType<typeof finding>[] = () => [],
): string[] {
  const prompts: string[] = [];
  Object.assign(
    context.modelRegistry,
    makeStreamRegistry([makeModel("openai", "gpt-6-luna")], async (_model, prompt) => {
      prompts.push(prompt);
      const flags = findings(prompt);
      return fakeAssistant(
        JSON.stringify({ action: flags.length === 0 ? "ok" : "flag", findings: flags }),
      );
    }),
  );
  return prompts;
}

export async function waitForEscalation(escFile: string): Promise<Escalation> {
  await waitFor(() => fs.existsSync(escFile), `escalation at ${escFile}`);
  const escalation = read(escFile, escalationSchema);
  assert.ok(escalation);
  return escalation;
}

export function makeErrorTurn(index: number): TurnEndEvent {
  return {
    type: "turn_end",
    turnIndex: index,
    message: fakeAssistant("tool failed"),
    messageEntryId: `err-msg-${index}`,
    toolResultEntryIds: [`err-tr-${index}`],
    toolResults: [
      {
        role: "toolResult",
        toolCallId: `err-tc-${index}`,
        toolName: "read",
        content: [{ type: "text", text: "ENOENT" }],
        isError: true,
        timestamp: index,
      },
    ],
    entries: [],
    continue: false,
    outcome: "completed",
    context: emptyBoundaryContext,
  };
}

export const opaqueWrite = `node -e 'require("node:fs").writeFileSync("src/app.ts", "child edit\\n")'`;
export const opaqueRead = `node -e 'require("node:fs").readFileSync("src/app.ts")'`;

async function sharedCheckoutFixture(t: TestContext, writer: "sibling" | "parent" = "sibling") {
  const repo = initGitRepo(t);
  const child = await startSentinel(t, repo, { queueCorrections: () => undefined });
  const { base, launch, context, runner, turnEnd, beforeSettle } = child;
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  if (writer === "sibling") {
    const sibling = makeLaunch(base, repo, { id: "sibling" });
    write(path.join(runDirectory(base, sibling.id), "launch.json"), sibling);
  }
  let index = 0;
  const run = async (
    input: { command: string } | { path: string; content: string },
    during?: () => Promise<void> | Promise<() => Promise<void>>,
  ) => {
    const toolName = "command" in input ? "bash" : "write";
    const toolCallId = `call-${++index}`;
    const call = { toolName, toolCallId, input };
    await runner.emitToolCall({ type: "tool_call", ...call });
    const after = await during?.();
    if ("command" in input) {
      execFileSync("bash", ["-c", input.command], { cwd: repo });
    } else {
      fs.writeFileSync(path.resolve(repo, input.path), input.content);
    }
    await after?.();
    await runner.emitToolResult({
      type: "tool_result",
      ...call,
      content: [],
      details: undefined,
      isError: false,
    });
    const turn = makeTurnEvent(toolName, toolCallId);
    turn.turnIndex = index - 1;
    turn.message = {
      ...fakeAssistant("", "toolUse"),
      content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: input }],
    };
    await turnEnd(turn, context);
  };
  return { ...child, repo, run, settle: (): unknown => beforeSettle(settleEvent, context) };
}

export const sharedCheckout: typeof sharedCheckoutFixture = sharedCheckoutFixture;

async function parentCheckoutFixture(t: TestContext) {
  const child = await sharedCheckoutFixture(t, "parent");
  const { repo, base } = child;
  const parent = await createNativeSessionFixture({
    cwd: repo,
    agentDir: base,
    settings: { subagents: { overseer: { enabled: true } } },
    configure: (pi) => new OverseerController(pi, () => base).register(),
  });
  t.after(parent.dispose);
  const runner = parent.session.extensionRunner;
  const beginParent = async (command: string, exit = 0) => {
    const call = { toolName: "bash", toolCallId: "parent-shell", input: { command } };
    await runner.emitToolCall({ type: "tool_call", ...call });
    const result = childProcess.spawnSync("bash", ["-c", command], { cwd: repo });
    assert.equal(result.status, exit);
    return async () => {
      await runner.emitToolResult({
        ...toolReceipt("bash", call.input),
        ...call,
        isError: result.status !== 0,
      });
    };
  };
  return { ...child, parentRunner: runner, beginParent };
}

export const parentCheckout: typeof parentCheckoutFixture = parentCheckoutFixture;
