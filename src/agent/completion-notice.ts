import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Attributed } from "../shared/message-origin.ts";
import { textSpan } from "../shared/message-text.ts";
import { formatCompletionOutput } from "./completion-budget.ts";
import type { Launch, Result } from "./contracts.ts";
import { REPORT_VERSION, safePrefix } from "./reports.ts";
import { telemetryText, withoutContributions } from "./usage.ts";

export interface Completion {
  readonly owner: string;
  readonly id: string;
  readonly inlineBytes?: number;
  readonly message: Attributed<Parameters<ExtensionAPI["sendMessage"]>[0]>;
}

function reportName(launch: Launch): string {
  return launch.name === undefined ? "" : ` Name: ${JSON.stringify(launch.name)}.`;
}

function reportDetails({ owner, id, name }: Launch) {
  return {
    owner,
    id,
    ...(name === undefined ? {} : { name }),
    completed: true,
    reportVersion: REPORT_VERSION,
  };
}

export function interruption(launch: Launch): Completion {
  const { owner, id } = launch;
  return {
    owner,
    id,
    message: {
      customType: "agent-completion",
      origin: { kind: "extension", name: "subagents" },
      display: true,
      content: `Child run ${id}: interrupted.${reportName(launch)} The child exited after admission without saving a result. Work may be partial; nothing was replayed. Check agent_runs inspect id=${id} before continuing.`,
      // completed identifies a terminal notice in the native receipt index, not a saved Result.
      details: { ...reportDetails(launch), status: "interrupted" },
    },
  };
}

const MAX_NOTICE_ERROR_CHARS = 2048;

function formatNoticeError(runId: string, error: string | undefined): string {
  if (error === undefined || error.length === 0) {
    return "";
  }
  if (error.length <= MAX_NOTICE_ERROR_CHARS) {
    return error;
  }
  return `${safePrefix(error, MAX_NOTICE_ERROR_CHARS)}... [error truncated; see agent_runs inspect id=${runId}]`;
}

export function notificationHeader(
  launch: Launch,
  result: Result,
  size: number | undefined,
): string {
  const telemetry = result.telemetry === undefined ? "" : ` [${telemetryText(result.telemetry)}]`;
  const error = formatNoticeError(launch.id, result.error);
  const unavailable = size === undefined ? " Reply unavailable." : "";
  return `Agent run ${launch.id}: ${result.status}.${reportName(launch)}${telemetry}${error === "" ? "" : ` ${error}`}${unavailable} For review.\n`;
}

export function notification(
  launch: Launch,
  result: Result,
  {
    file,
    size,
    budget,
    header = notificationHeader(launch, result, size),
  }: { file: string; size: number | undefined; budget: number; header?: string },
): Completion {
  const output =
    size === undefined ? undefined : formatCompletionOutput(file, launch.id, budget, size);
  return {
    owner: launch.owner,
    id: launch.id,
    inlineBytes: output?.inlineBytes ?? 0,
    message: {
      customType: "agent-completion",
      origin: { kind: "agent", name: launch.name ?? launch.sessionId },
      display: true,
      content: `${header}${output?.text ?? ""}`,
      details: {
        ...reportDetails(launch),
        result: withoutContributions(result),
        outputFile: file,
        // File cursors are bytes; the output span indexes the displayed JS string.
        page: output && { ...output.page, ...textSpan(header, output.text) },
      },
    },
  };
}
