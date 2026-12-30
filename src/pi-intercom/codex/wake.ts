import { execFile } from "node:child_process";
import { delimiter } from "node:path";
import { promisify } from "node:util";
import type { WakeDeliveryResult } from "../harness/types.ts";
import { errorMessage } from "../validation.ts";

const execFileAsync = promisify(execFile);
const CODEX_QUEUE_TIMEOUT_MS = 10_000;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const DESKTOP_CODEX_DIR =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS";

export interface CodexWakeOptions {
  readonly codexHome?: string | undefined;
  readonly codexExe?: string | undefined;
  readonly cwd?: string | undefined;
}

function configuredCodexExecutable(override?: string): string | undefined {
  if (override !== undefined && override !== "") {
    return override;
  }
  const configured = process.env["PI_INTERCOM_CODEX_EXE"];
  return configured !== undefined && configured !== "" ? configured : undefined;
}

export function resolveCodexLaunch(options: CodexWakeOptions = {}): {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.codexHome !== undefined && options.codexHome !== "") {
    env["CODEX_HOME"] = options.codexHome;
  }
  const configured = configuredCodexExecutable(options.codexExe);
  if (configured === undefined && process.platform === "darwin") {
    env["PATH"] = `${env["PATH"] ?? SYSTEM_PATH}${delimiter}${DESKTOP_CODEX_DIR}`;
  }
  return { command: configured ?? "codex", env };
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
  const { command, env } = resolveCodexLaunch(options);
  const args = ["queue", "--thread", threadId, "--message", message];
  try {
    await execFileAsync(command, args, {
      cwd: options.cwd,
      env,
      timeout: CODEX_QUEUE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}
