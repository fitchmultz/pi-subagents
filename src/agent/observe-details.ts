import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Launch, Waiting } from "./contracts.ts";
import { plainText } from "./journal-tail.ts";
import { Container, ScrollView, Text, truncateToWidth, visibleWidth } from "./observe-layout.ts";
import {
  effectiveModel,
  effectiveProvider,
  effectiveThinking,
  formatCompactDuration,
  formatCost,
  toPositiveDate,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "./observe-model.ts";

export interface DetailsDrawerOptions {
  readonly theme: ObserverTheme;
}

function isoUtc(timestamp: number | undefined): string | undefined {
  return toPositiveDate(timestamp)?.toISOString();
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.floor(bytes)} B`;
  }
  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${kib.toFixed(1)} KiB`;
  }
  return `${(kib / 1024).toFixed(1)} MiB`;
}

function formatModelSummary(snapshot: RunDetailsSnapshot): string {
  const { launch, row } = snapshot;
  const provider = effectiveProvider(row) ?? launch.provider;
  const model = effectiveModel(row) ?? launch.model;
  const prefix = `${provider}/`;
  const bareModel = model.startsWith(prefix) ? model.slice(prefix.length) : model;
  const modelLabel = provider.length > 0 ? `${provider}/${bareModel}` : bareModel;
  const thinking =
    row.persistent === true || launch.persistent === true
      ? "persistent"
      : (effectiveThinking(row) ?? launch.thinking);
  return `${modelLabel} · ${thinking}`;
}

function formatElapsed(
  snapshot: RunDetailsSnapshot,
  endedAt: number | undefined,
  now: number,
): string {
  const { launch, row } = snapshot;
  if (endedAt !== undefined && endedAt >= launch.createdAt && launch.createdAt > 0) {
    return formatCompactDuration(endedAt - launch.createdAt);
  }
  if (row.elapsedMs !== undefined && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0) {
    return formatCompactDuration(row.elapsedMs);
  }
  if (row.live && launch.createdAt > 0 && Number.isFinite(now)) {
    return formatCompactDuration(Math.max(0, now - launch.createdAt));
  }
  return "";
}

function formatTelemetryCount(
  value: number | undefined,
  singular: string,
  plural = `${singular}s`,
): string | undefined {
  return value !== undefined ? `${value} ${value === 1 ? singular : plural}` : undefined;
}

function formatTokens(tokens: number | undefined): string | undefined {
  return tokens !== undefined && Number.isFinite(tokens) ? `${tokens} tokens` : undefined;
}

function formatTelemetryLine(snapshot: RunDetailsSnapshot): string | undefined {
  const { row, result } = snapshot;
  const telemetry = result?.telemetry;
  const cost = formatCost(telemetry?.costUsd ?? row.costUsd);
  const parts = [
    formatTelemetryCount(telemetry?.turns ?? row.turns, "turn"),
    formatTelemetryCount(telemetry?.compactions ?? row.compactions, "compaction"),
    cost.length > 0 ? cost : undefined,
    formatTokens(row.totalTokens),
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function hasWaitingOrError(snapshot: RunDetailsSnapshot): boolean {
  const errorText = snapshot.result?.error ?? snapshot.row.error;
  return (
    (snapshot.waiting !== undefined && snapshot.waiting.work.length > 0) ||
    (errorText !== undefined && errorText.length > 0) ||
    (snapshot.wakeFailure !== undefined && snapshot.wakeFailure.length > 0)
  );
}

class KeyValueLine {
  private readonly label: string;
  private readonly value: InstanceType<typeof Text>;
  constructor(label: string, value: string) {
    this.label = label;
    this.value = new Text(value, 0, 0);
  }
  invalidate(): void {
    this.value.invalidate();
  }
  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const label = truncateToWidth(this.label, safeWidth - 1, "…");
    const labelWidth = visibleWidth(label);
    const wrapped = this.value.render(safeWidth - labelWidth);
    const lines = wrapped.length > 0 ? wrapped : [""];
    const prefix = " ".repeat(labelWidth);
    return lines.map((line, index) =>
      truncateToWidth((index === 0 ? label : prefix) + line, safeWidth, "…", true),
    );
  }
}

export class DetailsDrawer extends ScrollView {
  private readonly body: InstanceType<typeof Container>;
  private readonly theme: ObserverTheme;
  private lastBody?:
    | {
        snapshot: RunDetailsSnapshot | undefined;
        fields: readonly unknown[];
      }
    | undefined;

  constructor(options: DetailsDrawerOptions) {
    const body = new Container();
    super(body, {
      follow: "none",
      primary: false,
      overscroll: "contain",
      scrollbar: "always",
      scrollbarTrackStyle: (text) => options.theme.fg("scrollbarTrack", text),
      scrollbarThumbStyle: (text) => options.theme.fg("scrollbarThumb", text),
    });
    this.body = body;
    this.theme = options.theme;
  }

  update(snapshot: RunDetailsSnapshot | undefined, now: number): void {
    const previous = this.lastBody;
    if (snapshot === undefined) {
      if (previous !== undefined && previous.snapshot === undefined) {
        return;
      }
      this.lastBody = { snapshot, fields: [] };
      this.body.clear();
      this.addLine(this.theme.fg("muted", "Select a child run to inspect details."));
      return;
    }
    const { row } = snapshot;
    const endedAt = snapshot.result?.endedAt ?? row.endedAt;
    const elapsed = formatElapsed(snapshot, endedAt, now);
    const fields = [
      elapsed,
      effectiveProvider(row),
      effectiveModel(row),
      effectiveThinking(row),
      row.live,
      row.status,
    ];
    if (
      previous?.snapshot === snapshot &&
      fields.every((field, i) => previous.fields[i] === field)
    ) {
      return;
    }
    this.lastBody = { snapshot, fields };
    this.body.clear();
    this.addContextNotice(snapshot.launch);
    this.addIdentitySection(snapshot);
    this.addModelSection(snapshot, endedAt, elapsed);
    if (hasWaitingOrError(snapshot)) {
      this.addWaitingAndErrorSection(snapshot);
    }
    this.addAssignmentSection(snapshot.launch);

    const previousId = previous?.snapshot?.launch.id;
    if (previousId !== undefined && previousId !== snapshot.launch.id) {
      this.scrollToStart();
    }
  }

  private addLine(text: string): void {
    this.body.addChild(new Text(text, 0, 0));
  }

  private addHeading(title: string): void {
    this.addLine(this.theme.bold(this.theme.fg("accent", title)));
  }

  private addKeyValue(label: string, value: string, color?: ThemeColor): void {
    const styledValue = color !== undefined ? this.theme.fg(color, value) : value;
    this.body.addChild(new KeyValueLine(this.theme.fg("muted", `${label}: `), styledValue));
  }

  private addContextNotice(launch: Launch): void {
    if (launch.context !== "fork") {
      return;
    }
    this.addLine(this.theme.bold(this.theme.fg("warning", "Inherited parent context (fork)")));
    this.addLine(this.theme.fg("muted", "Fork context: includes inherited parent activity."));
  }

  private addOptionalKeyValue(label: string, value: string | undefined): void {
    if (value !== undefined && value.length > 0) {
      this.addKeyValue(label, value);
    }
  }

  private addIdentitySection(snapshot: RunDetailsSnapshot): void {
    const { launch } = snapshot;
    const successor = snapshot.successorId ?? snapshot.row.successorId;
    const outputSize =
      snapshot.outputBytes !== undefined ? ` (${formatBytes(snapshot.outputBytes)})` : "";
    const output =
      snapshot.outputFile !== undefined && snapshot.outputFile.length > 0
        ? `${snapshot.outputFile}${outputSize}`
        : undefined;
    this.addHeading("Identity & Lineage");
    this.addKeyValue("ID", launch.id);
    this.addOptionalKeyValue("Root", launch.rootId !== launch.id ? launch.rootId : undefined);
    this.addOptionalKeyValue("Predecessor", launch.predecessor);
    this.addOptionalKeyValue("Successor", successor);
    this.addKeyValue(
      "Mode",
      `${launch.readOnly === true ? "read-only" : "writable"} · ${launch.context}`,
    );
    this.addKeyValue("Cwd", launch.cwd);
    this.addKeyValue("Session", launch.sessionId);
    this.addKeyValue("Journal", launch.sessionFile);
    this.addOptionalKeyValue("Output", output);
  }

  private addModelSection(
    snapshot: RunDetailsSnapshot,
    endedAt: number | undefined,
    elapsed: string,
  ): void {
    const started = isoUtc(snapshot.launch.createdAt);
    const ended = isoUtc(endedAt);
    const timeParts: string[] = [];
    if (started !== undefined) {
      timeParts.push(`Started: ${started}`);
    }
    if (ended !== undefined) {
      timeParts.push(`Ended: ${ended}`);
    }
    if (elapsed.length > 0) {
      timeParts.push(`Elapsed: ${elapsed}`);
    }
    this.addHeading("Model & Telemetry");
    this.addKeyValue("Model", formatModelSummary(snapshot));
    if (timeParts.length > 0) {
      this.addLine(timeParts.join(this.theme.fg("dim", " · ")));
    }
    const telemetry = formatTelemetryLine(snapshot);
    if (telemetry !== undefined) {
      this.addKeyValue("Telemetry", telemetry);
    }
  }

  private addWaiting(waiting: Waiting): void {
    const descriptions = waiting.work.slice(0, 8).map((item) => plainText(item.description, 256));
    const remaining = waiting.work.length - descriptions.length;
    if (remaining > 0) {
      descriptions.push(`… +${remaining} more`);
    }
    this.addKeyValue(`Waiting (${waiting.work.length})`, descriptions.join(" · "), "warning");
  }

  private addWaitingAndErrorSection(snapshot: RunDetailsSnapshot): void {
    this.addHeading("Waiting & Errors");
    if (snapshot.waiting !== undefined && snapshot.waiting.work.length > 0) {
      this.addWaiting(snapshot.waiting);
    }
    const errorText = snapshot.result?.error ?? snapshot.row.error;
    if (errorText !== undefined && errorText.length > 0) {
      this.addKeyValue("Error", plainText(errorText, 1024), "error");
    }
    if (snapshot.wakeFailure !== undefined && snapshot.wakeFailure.length > 0) {
      this.addKeyValue("Wake failure", plainText(snapshot.wakeFailure, 1024), "error");
    }
  }

  private addAssignmentSection(launch: Launch): void {
    this.addHeading("Assignment");
    this.addKeyValue("Assignment preview", plainText(launch.prompt, 4096));
  }
}
