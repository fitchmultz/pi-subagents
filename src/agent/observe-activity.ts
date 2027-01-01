import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { isRecord, recordAt, type UnknownRecord } from "../shared/unknown.ts";
import type { NativeRecord } from "../shared/native-journal.ts";
import type { Card } from "./observe-card.ts";
import { plainText, type ConversationJournal } from "./journal-tail.ts";
import { MouseRegion, Text, truncateToWidth, visibleWidth } from "./observe-layout.ts";
import type { ObserverTheme } from "./observe-model.ts";
import { toolTarget, type ToolTarget } from "./observe-tool-target.ts";

export function timelineSettings(
  settings: Pick<SettingsManager, "getGlobalSettings" | "getHideThinkingBlock">,
): { hideThinking: boolean; compactTimeline: boolean } {
  return {
    hideThinking: settings.getHideThinkingBlock(),
    compactTimeline: Reflect.get(settings.getGlobalSettings(), "compactView") !== false,
  };
}

export interface ToolActivity {
  readonly name: string;
  readonly status: "running" | "saving" | "failed" | "done" | "unreturned";
  readonly origin?: object | undefined;
  readonly preparingAfter?: NativeRecord | null | undefined;
  readonly target?: ToolTarget | undefined;
}

export function toolActivityName(value: unknown): string {
  const name = typeof value === "string" ? plainText(value) : "";
  return name.length > 0 ? name : "tool";
}

export function unreturnedToolActivity(call: UnknownRecord): ToolActivity {
  const name = toolActivityName(call["name"]);
  return { name, status: "unreturned", origin: call, target: toolTarget(call["arguments"], name) };
}

export function savedToolActivity(
  entry: NativeRecord,
  journal: ConversationJournal,
): ToolActivity | undefined {
  const message = recordAt(entry.value, "message");
  if (message?.["role"] !== "toolResult") {
    return undefined;
  }
  const callId = message["toolCallId"];
  const call = typeof callId === "string" ? journal.callPreview(callId, entry.value.id) : undefined;
  const name = call?.["name"];
  return {
    name: toolActivityName(message["toolName"]),
    status: message["isError"] === true ? "failed" : "done",
    origin: call ?? entry,
    target: toolTarget(call?.["arguments"], typeof name === "string" ? name : undefined),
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

export interface ActivityDisclosure {
  expanded: boolean;
}

export class Activity implements Component {
  members: Card[] = [];
  selected = false;
  readonly id: string;
  disclosure?: ActivityDisclosure | undefined;
  private readonly theme: ObserverTheme;
  private readonly label = new Text("", 0, 0);
  private readonly row: InstanceType<typeof MouseRegion>;
  constructor(id: string, theme: ObserverTheme, toggle: () => void) {
    this.id = id;
    this.theme = theme;
    this.row = new MouseRegion(this.label, (event) => {
      if (event.type === "click" && event.button === "left") {
        toggle();
        return { handled: true };
      }
      return;
    });
  }
  get expanded(): boolean {
    return this.disclosure?.expanded ?? true;
  }
  render(width: number): readonly string[] {
    const counts = { failed: 0, running: 0, saving: 0, unreturned: 0, done: 0 };
    for (const card of this.members) {
      const status = card.activity?.status;
      if (status !== undefined) {
        counts[status]++;
      }
    }
    const { failed, running, saving, unreturned } = counts;
    const calls = this.members.length;
    const heading = `${this.selected ? "◉ " : ""}${this.expanded ? "▾" : "▸"} Activity`;
    const count = `${calls} call${calls === 1 ? "" : "s"}`;
    const failedCount = failed > 0 ? ` · ${this.theme.fg("error", `${failed} failed`)}` : "";
    const unreturnedCount = unreturned > 0 ? ` · ${unreturned} without result` : "";
    const runningCount = running > 0 ? ` · ${this.theme.fg("warning", `${running} running`)}` : "";
    const savingCount = saving > 0 ? ` · ${saving} saving` : "";
    const statuses = failedCount + unreturnedCount + runningCount + savingCount;
    const full = `${heading} · ${count}${statuses}`;
    const narrow = statuses.length > 0 ? heading + statuses : full;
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
