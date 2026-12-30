import {
  parseJsonRecord,
  readStdinText,
  sendHubRequest,
  waitHubInbound,
} from "../harness/daemon-protocol.ts";
import { resolveHarnessOwnerPid } from "../harness/process-owner.ts";
import { isValidExternalSessionId } from "../harness/types.ts";
import { isRecord } from "../validation.ts";

const HOOK_TIMEOUT_MS = 2000;
const TITLE_TIMEOUT_MS = 300;

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

async function handleHook(raw: string): Promise<number> {
  const payload = parseJsonRecord(raw) ?? {};
  const ownerPid = resolveHarnessOwnerPid("claude");
  const isEnd = payload["hook_event_name"] === "SessionEnd";
  const response = await sendHubRequest(
    {
      type: "hook",
      harness: "claude",
      payload,
      ...(ownerPid !== undefined ? { ownerPid } : {}),
    },
    { spawn: !isEnd, timeoutMs: HOOK_TIMEOUT_MS },
  );
  process.stdout.write(`${JSON.stringify(response ?? {})}\n`);
  return 0;
}

async function handleWait(raw: string): Promise<number> {
  const payload = parseJsonRecord(raw) ?? {};
  if (optionalString(payload, "agent_id") !== undefined) {
    return 0;
  }
  const sessionId = optionalString(payload, "session_id") ?? process.env["CLAUDE_CODE_SESSION_ID"];
  if (!isValidExternalSessionId(sessionId)) {
    return 0;
  }
  const ownerPid = resolveHarnessOwnerPid("claude");
  const result = await waitHubInbound({
    sessionId,
    ...(ownerPid !== undefined ? { ownerPid } : {}),
  });
  if (result.wake && result.text !== undefined && result.text !== "") {
    process.stderr.write(`${result.text}\n`);
    return 2;
  }
  return 0;
}

function titleModel(payload: Readonly<Record<string, unknown>>): string | undefined {
  if (isRecord(payload["model"])) {
    return (
      optionalString(payload["model"], "display_name") ?? optionalString(payload["model"], "id")
    );
  }
  return optionalString(payload, "model");
}

async function handleTitle(raw: string): Promise<number> {
  const payload = parseJsonRecord(raw);
  const sessionId = payload
    ? (optionalString(payload, "session_id") ?? process.env["CLAUDE_CODE_SESSION_ID"])
    : undefined;
  if (!payload || !isValidExternalSessionId(sessionId)) {
    return 0;
  }
  await sendHubRequest(
    {
      type: "title",
      harness: "claude",
      sessionId,
      title: optionalString(payload, "session_name") ?? optionalString(payload, "session_title"),
      cwd: optionalString(payload, "cwd"),
      modelName: titleModel(payload),
      transcriptPath: optionalString(payload, "transcript_path"),
    },
    { spawn: false, timeoutMs: TITLE_TIMEOUT_MS },
  );
  return 0;
}

async function runClaudeHookCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const raw = await readStdinText();
  const mode = argv[0];
  if (mode === "wait") {
    return await handleWait(raw);
  }
  if (mode === "title") {
    return await handleTitle(raw);
  }
  return await handleHook(raw);
}

if (import.meta.main) {
  process.stdout.on("error", () => {
    // A closed pipe must not make a hook fail closed.
  });
  process.stderr.on("error", () => {
    // A closed wake-result pipe must not crash the hook.
  });
  try {
    process.exitCode = await runClaudeHookCli();
  } catch {
    // Always fail open so Claude Code hooks are never disrupted.
    if (process.argv[2] !== "wait" && process.argv[2] !== "title") {
      process.stdout.write("{}\n");
    }
    process.exitCode = 0;
  }
}
