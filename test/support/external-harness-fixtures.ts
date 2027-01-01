import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { packageRoot } from "../../src/agent/host.ts";
import { agyWakeDir, agyWakeFilePath } from "../../src/pi-intercom/agy/paths.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { json, record, text } from "./assertions.ts";
import { deferCleanup, removeTempDir, setTestEnv } from "./cleanup.ts";
import { waitForValue } from "./native-readiness.ts";

const execFileAsync = promisify(execFile);

export const repoRoot: string = fileURLToPath(new URL("../../", import.meta.url));

export function isolateCodexHome(): void {
  // Never inherit a live control socket, even when the caller exports CODEX_HOME.
  process.env["CODEX_HOME"] = path.join(text(process.env["HOME"]), ".codex");
}

export function isolatedAgent(t: TestContext, prefix = "harness-agent-"): string {
  const directory = mkdtempSync(path.join(text(process.env["HOME"]), prefix));
  deferCleanup(t, () => removeTempDir(directory));
  setTestEnv(t, { PI_CODING_AGENT_DIR: directory });
  return directory;
}

export function waitFor<T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  return waitForValue(predicate, timeoutMs);
}

export interface McpClient {
  readonly proc: ChildProcess;
  readonly notifications: readonly Readonly<Record<string, unknown>>[];
  readonly call: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly tool: (
    name: string,
    args: Readonly<Record<string, unknown>>,
    meta?: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly close: () => Promise<void>;
}

export async function startStdioMcp(
  t: TestContext,
  entry: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<McpClient> {
  const proc = spawn(process.execPath, [entry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  const exited = once(proc, "exit");
  const pending = new Map<number, (msg: Readonly<Record<string, unknown>>) => void>();
  const notifications: Readonly<Record<string, unknown>>[] = [];
  let nextId = 1;
  const rl = createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    if (line.trim() === "") {
      return;
    }
    const parsed = record(json(line));
    if (typeof parsed["method"] === "string" && !Object.hasOwn(parsed, "id")) {
      notifications.push(parsed);
    }
    if (typeof parsed["id"] === "number") {
      const resolve = pending.get(parsed["id"]);
      if (resolve !== undefined) {
        pending.delete(parsed["id"]);
        resolve(parsed);
      }
    }
  });

  const call = (
    method: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Promise<Readonly<Record<string, unknown>>> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 20_000);
      timer.unref();
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const close = async (): Promise<void> => {
    rl.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end();
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, 5_000);
      killTimer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  };
  deferCleanup(t, close);

  const initResp = await call("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test-harness", version: "1.0" },
  });
  assert.equal(record(initResp["result"])["protocolVersion"], "2025-11-25");
  const tool: McpClient["tool"] = (name, args, meta = {}) =>
    call("tools/call", { name, arguments: args, _meta: meta });
  return { proc, notifications, call, tool, close };
}

export async function startAgyMcp(
  t: TestContext,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<McpClient> {
  const client = await startStdioMcp(t, "src/pi-intercom/agy/mcp-server.ts", extraEnv);
  await waitFor(() => (existsSync(agyControlSocketPath(process.pid)) ? true : undefined));
  return client;
}

export function mcpText(response: Readonly<Record<string, unknown>>): string {
  const result = record(response["result"]);
  const content = result["content"];
  assert.ok(Array.isArray(content) && content.length > 0);
  return text(record(content[0])["text"]);
}

export function replyArguments(message: string): Record<string, unknown> {
  const args = /intercom\((\{.+\})\)/u.exec(message)?.[1];
  assert.ok(args !== undefined, message);
  return json(args);
}

export function assertExactReply(message: string, to: string): void {
  assert.deepEqual(replyArguments(message), { action: "send", to, exact: true, message: "..." });
}

export async function runHookScript(
  entry: string,
  payload: Readonly<Record<string, unknown>>,
  options: {
    readonly args?: readonly string[] | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
  } = {},
): Promise<Readonly<Record<string, unknown>>> {
  const child = execFileAsync(process.execPath, [entry, ...(options.args ?? [])], {
    env: { ...process.env, ...options.env },
    maxBuffer: 1024 * 1024,
  });
  child.child.stdin?.end(JSON.stringify(payload));
  const { stdout } = await child;
  return stdout.trim() === "" ? {} : record(json(stdout));
}

export function runAgyHook(
  payload: Readonly<Record<string, unknown>>,
  subcommand?: "title",
): Promise<Readonly<Record<string, unknown>>> {
  return runHookScript("src/pi-intercom/agy/hook-cli.ts", payload, {
    args: subcommand === undefined ? undefined : [subcommand],
  });
}

export function runClaudeHook(
  payload: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, unknown>>> {
  return runHookScript("src/pi-intercom/claude/hook-cli.ts", payload);
}

export function runCodexHook(
  payload: Readonly<Record<string, unknown>>,
  env?: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, unknown>>> {
  return runHookScript("src/pi-intercom/codex/hook-cli.ts", payload, { env });
}

export function agyMeta(
  conversationId: string,
  rootConversationId = conversationId,
): Readonly<Record<string, string>> {
  return {
    "antigravity.google/conversation_id": conversationId,
    "antigravity.google/root_conversation_id": rootConversationId,
  };
}

export function waitForExitCode(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => {
      resolve(code);
    });
  });
}

export async function armClaudeWaiter(
  claudeMcp: McpClient,
  sessionId: string,
  meta: Readonly<Record<string, unknown>> = {},
): Promise<{
  readonly exitCode: Promise<number | null>;
  readonly stderr: () => string;
}> {
  const waiter = spawn(process.execPath, ["src/pi-intercom/claude/hook-cli.ts", "wait"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  let output = "";
  waiter.stderr.setEncoding("utf8");
  waiter.stderr.on("data", (chunk: string) => {
    output += chunk;
  });
  waiter.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: sessionId }));
  const exitCode = waitForExitCode(waiter);

  await waitFor(async () => {
    const resp = await claudeMcp.tool("intercom", { action: "status" }, meta);
    return mcpText(resp).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined;
  });

  return { exitCode, stderr: () => output };
}

export function readJsonLines(filePath: string): Readonly<Record<string, unknown>>[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = readFileSync(filePath, "utf8");
  const end = raw.lastIndexOf("\n");
  if (end < 0) {
    return [];
  }
  return raw
    .slice(0, end)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => record(json(line)));
}

export function installFakeCodexCli(
  t: TestContext,
  dir: string,
  options: {
    readonly threadTitle?: string | undefined;
    readonly turnText?: string | undefined;
    readonly createdAt?: number | undefined;
    readonly active?: boolean | undefined;
    readonly delayTitle?: boolean | undefined;
  } = {},
): { readonly exe: string; readonly log: string } {
  const log = path.join(dir, "codex-queue.jsonl");
  const exe = path.join(dir, "fake-codex.mjs");
  const threadTitle = options.threadTitle ?? "Codex Builder";
  const turnText = options.turnText ?? "Codex finalized schema patch.";
  writeFileSync(
    exe,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'if (process.argv[2] === "app-server") {',
      "  const rl = createInterface({ input: process.stdin });",
      '  rl.on("line", (line) => {',
      "    const msg = JSON.parse(line);",
      "    if (msg.id === undefined) return;",
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } }) + "\\n");',
      "      return;",
      "    }",
      '    if (msg.method === "hooks/list") {',
      '      const hooks = ["preToolUse", "postToolUse", "stop"].map(eventName => ({',
      '        eventName, source: "user", handlerType: "command", command: "node /dist/pi-intercom/codex/hook-cli.js",',
      '        enabled: true, trustStatus: "trusted",',
      "      }));",
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ hooks, warnings: [], errors: [] }] } }) + "\\n");',
      "      return;",
      "    }",
      '    if (msg.method === "thread/read") {',
      ...(options.delayTitle === true ? ["      setTimeout(() => {"] : []),
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: ${JSON.stringify(threadTitle)}, preview: ${JSON.stringify(threadTitle)}, createdAt: ${options.createdAt ?? 1} } } }) + "\\n");`,
      ...(options.delayTitle === true ? ["      }, 500);"] : []),
      "      return;",
      "    }",
      '    if (msg.method === "thread/turns/list") {',
      '      if (msg.params.itemsView === "summary" && msg.params.limit === 1 && msg.params.sortDirection === "desc") {',
      `        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ status: "${options.active === true ? "inProgress" : "completed"}" }] } }) + "\\n");`,
      "        return;",
      "      }",
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "codex-turn-1", status: "completed", error: null, items: [{ type: "agentMessage", phase: "final_answer", text: ${JSON.stringify(turnText)} }] }], nextCursor: null } }) + "\\n");`,
      "    }",
      "  });",
      "} else {",
      `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }) + "\\n");`,
      '  process.stdout.write("Queued message ok\\n");',
      "}",
    ].join("\n"),
  );
  chmodSync(exe, 0o755);
  setTestEnv(t, { PI_INTERCOM_CODEX_EXE: exe });
  return { exe, log };
}

export function installFakeAgentApiWake(
  workspace: string,
  convId: string,
): {
  readonly wakeLog: string;
  readonly wakePath: string;
} {
  const wakeLog = path.join(workspace, "agentapi-calls.jsonl");
  const fakeAgy = path.join(workspace, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN }) + "\\n");`,
      'process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }) + "\\n");',
    ].join("\n"),
  );
  chmodSync(fakeAgy, 0o755);
  mkdirSync(agyWakeDir(), { recursive: true, mode: 0o700 });
  const wakePath = agyWakeFilePath(convId);
  writeFileSync(
    wakePath,
    `${[
      "ANTIGRAVITY_LS_ADDRESS=localhost:54321",
      "ANTIGRAVITY_CSRF_TOKEN=secret-csrf-token",
      `ANTIGRAVITY_AGENTAPI_EXE=${fakeAgy}`,
    ].join("\n")}\n`,
    { mode: 0o600 },
  );
  return { wakeLog, wakePath };
}

export function delegationFixture(
  t: TestContext,
  options: {
    readonly agentPrefix?: string | undefined;
    readonly rootPrefix?: string | undefined;
    readonly thinking?: string | undefined;
    readonly bindEnv?: boolean | undefined;
  } = {},
): {
  readonly workspace: string;
  readonly testRoot: string;
  readonly agentDir: string;
  readonly env: Readonly<Record<string, string>>;
} {
  const agentDir = isolatedAgent(t, options.agentPrefix ?? "harness-agent-");
  const testRoot = mkdtempSync(
    path.join(text(process.env["HOME"]), options.rootPrefix ?? "harness-delegate-"),
  );
  const workspace = path.join(testRoot, "workspace");
  mkdirSync(workspace, { recursive: true });
  deferCleanup(t, () => removeTempDir(testRoot));

  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "single-agent-fixture",
      defaultModel: "literal-model",
      defaultThinkingLevel: options.thinking ?? "medium",
      extensions: [path.join(repoRoot, "test/fixtures/single-agent-provider.mjs")],
      defaultProjectTrust: "always",
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
  );

  const env: Readonly<Record<string, string>> = {
    PI_CODING_AGENT_DIR: agentDir,
    PI_PACKAGE_DIR: packageRoot(),
    SINGLE_AGENT_TEST_ROOT: testRoot,
    PI_OFFLINE: "1",
  };
  if (options.bindEnv !== false) {
    setTestEnv(t, {
      PI_PACKAGE_DIR: env["PI_PACKAGE_DIR"],
      SINGLE_AGENT_TEST_ROOT: env["SINGLE_AGENT_TEST_ROOT"],
      PI_OFFLINE: env["PI_OFFLINE"],
    });
  }
  return { workspace, testRoot, agentDir, env };
}
