import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Completion } from "../../agent/notifications.ts";
import { formatAttachments, formatForwardedNoticeHeader } from "../message-format.ts";
import type { Message, SessionInfo } from "../types.ts";
import { errorMessage, isRecord } from "../validation.ts";
import { resolveAgentApiCommand, type AgyWakeCredentials } from "./paths.ts";

const execFileAsync = promisify(execFile);
const AGENTAPI_TIMEOUT_MS = 10_000;

export interface AgentApiDeliveryResult {
  readonly ok: boolean;
  readonly reason?: string | undefined;
}

export interface ConversationLineage {
  readonly isSubagent: boolean;
}

export function formatAgyInboundMessage(
  from: SessionInfo,
  message: Message,
  options: { readonly replyTarget?: string | undefined } = {},
): string {
  const body = `${message.content.text}${formatAttachments(message.content.attachments ?? [])}`;
  const forwarded = formatForwardedNoticeHeader(from, message);
  if (forwarded !== undefined) {
    return `${forwarded}\n\n${body}`;
  }
  const sender = from.name !== undefined && from.name !== "" ? from.name : from.id;
  const target = options.replyTarget ?? from.id;
  const command = `intercom(${JSON.stringify({ action: "send", to: target, message: "..." })})`;
  const replyLine = `\n\nTo respond (if needed), call the intercom MCP tool: ${command} (do not send acknowledgements: a send wakes an idle peer).`;
  const header = `**Intercom message from ${sender}** (peer: ${from.id}, cwd: ${from.cwd})${replyLine}`;
  return `${header}\n\n${body}`;
}

export function formatAgyInboundTitle(from: SessionInfo): string {
  const sender = from.name !== undefined && from.name !== "" ? from.name : from.id.slice(0, 8);
  return `Intercom from ${sender}`;
}

function completionContentText(content: Completion["message"]["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function completionRunId(notice: Completion): string {
  const details = notice.message.details;
  return isRecord(details) && typeof details.id === "string" ? details.id : notice.id;
}

function completionStatusLabel(notice: Completion): string {
  const details = notice.message.details;
  const result = isRecord(details) && isRecord(details.result) ? details.result : undefined;
  return typeof result?.status === "string" ? result.status : "settled";
}

export function formatAgyAgentNotice(notice: Completion): {
  readonly title: string;
  readonly text: string;
} {
  const runId = completionRunId(notice);
  const shortId = runId.slice(0, 8);
  const body = completionContentText(notice.message.content);
  switch (notice.message.customType) {
    case "agent-escalation":
      return {
        title: `Overseer checkpoint (${shortId})`,
        text: `**Overseer checkpoint paused child run** (\`id\`: \`${runId}\`)\n\n${body}`,
      };
    case "overseer-note":
      return {
        title: `Overseer heads-up (${shortId})`,
        text: `**Overseer non-blocking heads-up** (\`id\`: \`${runId}\`)\n\n${body}`,
      };
    default: {
      const status = completionStatusLabel(notice);
      return {
        title: `Child run ${status} (${shortId})`,
        text: `**Child run ${status}** (\`id\`: \`${runId}\`) — use the \`agent_runs\` MCP tool (\`inspect\`, \`continue\`, \`stop\`) if follow-up is needed.\n\n${body}`,
      };
    }
  }
}

export async function sendViaAgentApi(
  credentials: AgyWakeCredentials,
  conversationId: string,
  title: string,
  content: string,
): Promise<AgentApiDeliveryResult> {
  const { command, prefixArgs } = resolveAgentApiCommand(credentials.agentApiExe);
  const args = [...prefixArgs, "send-message", `--title=${title}`, conversationId, content];
  const env = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: credentials.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: credentials.csrfToken,
  };
  try {
    await execFileAsync(command, args, {
      env,
      timeout: AGENTAPI_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

export async function inspectConversationLineage(
  credentials: AgyWakeCredentials,
  conversationId: string,
): Promise<ConversationLineage | undefined> {
  const { command, prefixArgs } = resolveAgentApiCommand(credentials.agentApiExe);
  const env = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: credentials.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: credentials.csrfToken,
  };
  try {
    const { stdout } = await execFileAsync(
      command,
      [...prefixArgs, "get-conversation-metadata", conversationId],
      { env, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed: unknown = JSON.parse(stdout);
    const metadata = extractMetadata(parsed);
    if (!metadata) {
      return;
    }
    const parentId =
      typeof metadata.parentConversationId === "string" ? metadata.parentConversationId : "";
    const nestingDepth = typeof metadata.nestingDepth === "number" ? metadata.nestingDepth : 0;
    const isSubagent = parentId !== "" || nestingDepth > 0 || metadata.subagentSpec !== null;
    return { isSubagent };
  } catch {
    return;
  }
}

function extractMetadata(parsed: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(parsed) || !isRecord(parsed.response)) {
    return;
  }
  const convMeta = parsed.response.conversationMetadata;
  if (!isRecord(convMeta) || !isRecord(convMeta.metadata)) {
    return;
  }
  return convMeta.metadata;
}
