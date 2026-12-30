import { parseJsonRecord, readStdinText, sendHubRequest } from "../harness/daemon-protocol.ts";
import { resolveHarnessOwnerPid } from "../harness/process-owner.ts";

const HOOK_TIMEOUT_MS = 2000;

async function runCodexHookCli(): Promise<number> {
  const raw = await readStdinText();
  const payload = parseJsonRecord(raw) ?? {};
  const ownerPid = resolveHarnessOwnerPid("codex");
  const isEnd = payload["hook_event_name"] === "SessionEnd";
  const codexHome =
    process.env["CODEX_HOME"] !== undefined && process.env["CODEX_HOME"] !== ""
      ? process.env["CODEX_HOME"]
      : undefined;
  const response = await sendHubRequest(
    {
      type: "hook",
      harness: "codex",
      payload,
      ...(ownerPid !== undefined ? { ownerPid } : {}),
      ...(codexHome !== undefined ? { codexHome } : {}),
    },
    { spawn: !isEnd, timeoutMs: HOOK_TIMEOUT_MS },
  );
  process.stdout.write(`${JSON.stringify(response ?? {})}\n`);
  return 0;
}

if (import.meta.main) {
  process.stdout.on("error", () => {
    // A closed pipe must not make a hook fail closed.
  });
  try {
    process.exitCode = await runCodexHookCli();
  } catch {
    // Always fail open so Codex hooks are never disrupted.
    process.stdout.write("{}\n");
    process.exitCode = 0;
  }
}
