import { truncateToWidth, visibleWidth, type Container } from "@earendil-works/pi-tui";
import { actionText, fitLabel, packedHints } from "../shared/tui-action.ts";
import { activityFields, FIELD_SEPARATOR } from "./observe-label.ts";
import type { ObserverRow, ObserverTheme } from "./observe-model.ts";

type StripRow = Pick<ObserverRow, "id" | "name" | "status" | "waitingCount" | "activity" | "mode">;

export interface WidgetSnapshot {
  readonly liveness: "checking" | "unavailable" | "ready";
  readonly activeCount: number;
  readonly rows: readonly StripRow[];
}

function stripStatus(shown: WidgetSnapshot): string {
  const { activeCount, liveness } = shown;
  if (liveness === "unavailable") {
    return activeCount === 0
      ? "live status unavailable"
      : `${activeCount} known active · incomplete`;
  }
  if (liveness === "checking") {
    return activeCount === 0 ? "checking live runs…" : `${activeCount}+ active · checking…`;
  }
  const showing = shown.rows.length < activeCount ? ` · showing ${shown.rows.length}` : "";
  return `${activeCount} active${showing}`;
}

function stripRowLabel(theme: ObserverTheme, row: StripRow, width: number): string {
  const waiting = row.waitingCount ?? 0;
  const identity = `${theme.fg("muted", "●")} ${theme.bold(row.name)}`;
  const space = width - visibleWidth(identity);
  const activity =
    waiting > 0
      ? [
          [`waiting (${waiting})`, "waiting"].find((label) => visibleWidth(label) + 1 <= space) ??
            "wait",
        ]
      : activityFields(row.activity ?? row.status);
  const first = activity[0] ?? "";
  const firstWidth = visibleWidth(first);
  if (waiting > 0 && space <= firstWidth && width > firstWidth + 3) {
    const name = truncateToWidth(identity, width - firstWidth - 1, "…");
    return `${name} ${theme.fg("dim", first)}`;
  }
  const separator = visibleWidth(FIELD_SEPARATOR) + firstWidth <= space ? FIELD_SEPARATOR : " ";
  const fields =
    row.mode !== undefined &&
    visibleWidth(`${row.mode}${separator}${first}`) + visibleWidth(separator) <= space
      ? [row.mode, ...activity]
      : activity;
  return fitLabel(
    identity,
    fields.map((field) => theme.fg("dim", field)),
    width,
    theme.fg("dim", separator),
  );
}

/** Builds the above-editor active-agent strip into `content` from one presentation snapshot. */
export function populateStrip(
  content: Container,
  theme: ObserverTheme,
  shown: WidgetSnapshot,
  width: number,
  open: (id: string) => void,
): void {
  content.clear();
  content.addChild(
    actionText(theme.fg("muted", `Agents: ${stripStatus(shown)} · /agents`), () => open("")),
  );
  const columns = shown.rows.length > 2 ? 2 : 1;
  const separator = "  ";
  for (let start = 0; start < shown.rows.length; start += columns) {
    const group = shown.rows.slice(start, start + columns);
    const first = group[0];
    if (group.length === 1 && first !== undefined) {
      content.addChild(actionText(stripRowLabel(theme, first, width), () => open(first.id)));
      continue;
    }
    const cellWidth = Math.max(1, Math.floor((width - visibleWidth(separator)) / group.length));
    content.addChild(
      packedHints(
        group.map((run) => ({
          text: stripRowLabel(theme, run, cellWidth),
          action: () => open(run.id),
        })),
        { width, separator },
      ),
    );
  }
}
