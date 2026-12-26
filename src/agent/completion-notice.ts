import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { textSpan } from "../shared/message-text.ts";
import { formatCompletionOutput } from "./completion-budget.ts";
import type { Launch, Result } from "./contracts.ts";
import { activeOverseer } from "./overseer.ts";
import { formatFindingsLines, judgeUnavailable } from "./overseer-evidence.ts";
import { readFinalNotes } from "./overseer-sentinel.ts";
import { REPORT_VERSION } from "./reports.ts";
import { telemetryText, withoutContributions } from "./usage.ts";

export interface Completion {
  readonly owner: string;
  readonly id: string;
  readonly inlineBytes?: number;
  readonly message: Parameters<ExtensionAPI["sendMessage"]>[0];
}

function judgeUnavailableHint(
  base: string,
  launch: Launch,
  live: ReturnType<typeof activeOverseer>,
): string {
  const unavailable =
    live.enabled && live.judge !== "off" ? judgeUnavailable(base, launch.id) : undefined;
  if (unavailable === undefined) {
    return "";
  }
  const structuralNote = live.structuralCheckpoints
    ? "Structural checkpoints still ran."
    : "Structural checkpoints are disabled.";
  return `\n[Overseer reviewer unavailable: no model evaluated the last changes (${unavailable.summary}). ${structuralNote}]`;
}

function finalNotesHint(
  base: string,
  launch: Launch,
  live: ReturnType<typeof activeOverseer>,
): string {
  const notes = live.enabled && live.judge !== "off" ? readFinalNotes(base, launch.id) : [];
  return notes
    .filter(({ findings }) => findings.length > 0)
    .map(({ model, findings }) =>
      [
        "",
        `[Overseer review notes (non-blocking) — ${model}]`,
        ...formatFindingsLines(findings),
      ].join("\n"),
    )
    .join("");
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
      display: true,
      content: `Child run ${id}: interrupted.${reportName(launch)} The child exited after admission without saving a result. Work may be partial; nothing was replayed. Check agent_runs inspect id=${id} before continuing.`,
      // completed identifies a terminal notice in the native receipt index, not a saved Result.
      details: { ...reportDetails(launch), status: "interrupted" },
    },
  };
}

export function notification(
  base: string,
  launch: Launch,
  result: Result,
  { file, size, budget }: { file: string; size: number | undefined; budget: number },
): Completion {
  const output =
    size === undefined ? undefined : formatCompletionOutput(file, launch.id, budget, size);
  const telemetry = result.telemetry === undefined ? "" : ` [${telemetryText(result.telemetry)}]`;
  const live = activeOverseer(base, launch);
  const hint = judgeUnavailableHint(base, launch, live);
  const review = finalNotesHint(base, launch, live);
  const header = `Agent run ${launch.id}: ${result.status}.${reportName(launch)}${telemetry} ${result.error ?? ""}\n`;
  return {
    owner: launch.owner,
    id: launch.id,
    inlineBytes: output?.inlineBytes ?? 0,
    message: {
      customType: "agent-completion",
      display: true,
      content: `${header}${output?.text ?? ""}${hint}${review}`,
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
