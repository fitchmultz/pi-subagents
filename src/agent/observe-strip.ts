import type { Theme } from "@earendil-works/pi-coding-agent";
import { TruncatedText, type Container } from "@earendil-works/pi-tui";
import { actionText } from "../shared/tui-action.ts";
import type { ObserverRow } from "./observe-model.ts";

export interface WidgetSnapshot {
  readonly status: string;
  readonly attention: boolean;
  readonly rows: readonly ObserverRow[];
  readonly more: number;
  readonly error: string;
}

function stripDetail(row: ObserverRow): string {
  const waiting = row.waitingCount === undefined ? undefined : `waiting (${row.waitingCount})`;
  return waiting ?? row.activity ?? row.status;
}

/** Builds the above-editor active-agent strip into `content` from one presentation snapshot. */
export function populateStrip(
  content: Container,
  theme: Theme,
  shown: WidgetSnapshot,
  open: (id: string) => void,
): void {
  content.clear();
  content.addChild(
    actionText(theme.fg(shown.attention ? "warning" : "accent", shown.status), () => open("")),
  );
  for (const row of shown.rows) {
    const active = row.live;
    const glyph = active ? "●" : "○";
    const color = active ? "accent" : "warning";
    const detail = stripDetail(row);
    const mode = row.mode === undefined ? "" : ` · ${row.mode}`;
    content.addChild(
      actionText(`${theme.fg(color, glyph)} ${theme.bold(row.name)}${mode} · ${detail}`, () =>
        open(row.id),
      ),
    );
  }
  if (shown.more > 0) {
    content.addChild(actionText(theme.fg("dim", `+${shown.more} more · /agents`), () => open("")));
  }
  if (shown.error.length > 0) {
    content.addChild(new TruncatedText(theme.fg("warning", shown.error), 0, 0));
  }
}
