import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WakeDeliveryResult } from "../harness/types.ts";
import { errorMessage } from "../validation.ts";

const execFileAsync = promisify(execFile);
const CODEX_QUEUE_TIMEOUT_MS = 10_000;

export interface CodexWakeOptions {
  readonly codexHome?: string | undefined;
  readonly codexExe?: string | undefined;
  readonly cwd?: string | undefined;
}

export function resolveCodexExecutable(override?: string): string {
  if (override !== undefined && override !== "") {
    return override;
  }
  const configured = process.env.PI_INTERCOM_CODEX_EXE;
  return configured !== undefined && configured !== "" ? configured : "codex";
}

/**
 * Enqueues a message onto a live Codex thread via Codex's native durable queue.
 * Loaded idle CLI and ChatGPT Desktop threads poll queue_1.sqlite and wake automatically.
 */
export async function sendViaCodexQueue(
  threadId: string,
  message: string,
  options: CodexWakeOptions = {},
): Promise<WakeDeliveryResult> {
  const command = resolveCodexExecutable(options.codexExe);
  const args = ["queue", "--thread", threadId, "--message", message];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.codexHome !== undefined && options.codexHome !== ""
      ? { CODEX_HOME: options.codexHome }
      : {}),
  };
  try {
    await execFileAsync(command, args, {
      cwd: options.cwd,
      env,
      timeout: CODEX_QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}
