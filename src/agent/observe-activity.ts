import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { isRecord, recordAt } from "../shared/unknown.ts";
import type { NativeRecord } from "../shared/native-journal.ts";
import type { Card } from "./observe-card.ts";
import { plainText } from "./journal-tail.ts";
import { MouseRegion, Text, truncateToWidth, visibleWidth } from "./observe-layout.ts";
import type { ObserverTheme } from "./observe-model.ts";

export type CompactTimeline = boolean | "hybrid";

export function timelineSettings(
  settings: Pick<SettingsManager, "getGlobalSettings" | "getHideThinkingBlock">,
): { hideThinking: boolean; compactTimeline: CompactTimeline } {
  const mode: unknown = Reflect.get(settings.getGlobalSettings(), "compactView");
  return {
    hideThinking: settings.getHideThinkingBlock(),
    compactTimeline: mode === "hybrid" ? "hybrid" : mode !== false,
  };
}

export interface ToolActivity {
  readonly name: string;
  readonly status: "running" | "saving" | "failed" | "done";
  readonly callId?: string | undefined;
  readonly target?: string | undefined;
}

export function savedToolActivity(entry: NativeRecord): ToolActivity | undefined {
  const message = recordAt(entry.value, "message");
  if (message?.["role"] !== "toolResult") {
    return undefined;
  }
  const name = message["toolName"];
  const callId = message["toolCallId"];
  const sanitized = typeof name === "string" ? plainText(name) : "";
  return {
    name: sanitized.length > 0 ? sanitized : "tool",
    status: message["isError"] === true ? "failed" : "done",
    callId: typeof callId === "string" ? callId : undefined,
  };
}

/** An assistant entry carrying calls alone is represented by its tool rows. */
export function onlyToolCalls(entry: NativeRecord): boolean {
  const message = recordAt(entry.value, "message");
  const content = message?.["content"];
  return (
    message?.["role"] === "assistant" &&
    message["errorMessage"] === undefined &&
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block: unknown) => isRecord(block) && block["type"] === "toolCall")
  );
}

export class Activity implements Component {
  members: Card[] = [];
  selected = false;
  readonly id: string;
  expanded: boolean;
  private readonly theme: ObserverTheme;
  private readonly label = new Text("", 0, 0);
  private readonly row: InstanceType<typeof MouseRegion>;
  constructor(id: string, expanded: boolean, theme: ObserverTheme, toggle: () => void) {
    this.id = id;
    this.expanded = expanded;
    this.theme = theme;
    this.row = new MouseRegion(this.label, (event) => {
      if (event.type === "click" && event.button === "left") {
        toggle();
        return { handled: true };
      }
      return;
    });
  }
  render(width: number): readonly string[] {
    let failed = 0;
    let running = 0;
    let saving = 0;
    for (const card of this.members) {
      const status = card.activity?.status;
      if (status === "failed") {
        failed++;
      } else if (status === "running") {
        running++;
      } else if (status === "saving") {
        saving++;
      }
    }
    const calls = this.members.length;
    const heading = `${this.selected ? "◉ " : ""}${this.expanded ? "▾" : "▸"} Activity`;
    const count = `${calls} call${calls === 1 ? "" : "s"}`;
    const failedCount = failed > 0 ? ` · ${this.theme.fg("error", `${failed} failed`)}` : "";
    const runningCount = running > 0 ? ` · ${this.theme.fg("warning", `${running} running`)}` : "";
    const savingCount = saving > 0 ? ` · ${saving} saving` : "";
    const full = `${heading} · ${count}${failedCount}${runningCount}${savingCount}`;
    const narrow =
      failed + running + saving > 0
        ? `${heading}${failedCount}${runningCount}${savingCount}`
        : full;
    this.label.setText(
      this.theme.fg("muted", truncateToWidth(visibleWidth(full) <= width ? full : narrow, width)),
    );
    return this.row.render(width);
  }
  invalidate(): void {
    this.row.invalidate();
  }
  handleMouse(event: TuiMouseEvent): ReturnType<InstanceType<typeof MouseRegion>["handleMouse"]> {
    return this.row.handleMouse(event);
  }
}
