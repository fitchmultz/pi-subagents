import type * as Tui from "@earendil-works/pi-tui";

type TuiActionPrimitives = Pick<
  typeof Tui,
  "MouseRegion" | "TruncatedText" | "truncateToWidth" | "visibleWidth"
>;

export interface TuiActionHelpers {
  readonly actionText: (text: string, action: (column: number) => void) => Tui.Component;
  readonly actionHints: (hints: readonly { text: string; action: () => void }[]) => Tui.Component;
}

/** Builds clickable single-line text and hint strips from one resolved pi-tui instance. */
export function createTuiActions(tui: TuiActionPrimitives): TuiActionHelpers {
  const actionText = (text: string, action: (column: number) => void): Tui.Component => {
    const component = new tui.TruncatedText(text, 0, 0);
    return new tui.MouseRegion(component, (event) => {
      if (
        (event.type !== "press" && event.type !== "click") ||
        event.button !== "left" ||
        event.x >= tui.visibleWidth(tui.truncateToWidth(text, event.width))
      ) {
        return;
      }
      if (event.type === "click") {
        action(event.x);
      }
      return { handled: true, render: event.type === "click" };
    });
  };

  const actionHints = (hints: readonly { text: string; action: () => void }[]): Tui.Component =>
    actionText(hints.map((hint) => hint.text).join(" · "), (column) => {
      let start = 0;
      for (const hint of hints) {
        const end = start + tui.visibleWidth(hint.text);
        if (column >= start && column < end) {
          hint.action();
          return;
        }
        start = end + 3;
      }
    });

  return { actionText, actionHints };
}
