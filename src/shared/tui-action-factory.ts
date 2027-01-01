import type * as Tui from "@earendil-works/pi-tui";

type TuiActionPrimitives = Pick<
  typeof Tui,
  "MouseRegion" | "TruncatedText" | "truncateToWidth" | "visibleWidth"
>;

export interface ActionRowHandlers {
  readonly onPress?: (() => void) | undefined;
  readonly onClick: () => void;
}

export interface PackedHintItem {
  readonly text: string;
  readonly display?: string | undefined;
  readonly action: () => void;
}

export interface PackedHintsOptions {
  readonly width: number;
  readonly separator?: string | undefined;
  readonly separatorDisplay?: string | undefined;
}

export interface TuiActionHelpers {
  readonly fitLabel: (
    primary: string,
    fields: readonly string[],
    width: number,
    separator: string,
  ) => string;
  readonly actionText: (text: string, action: (column: number) => void) => Tui.Component;
  readonly actionHints: (hints: readonly { text: string; action: () => void }[]) => Tui.Component;
  readonly actionRow: (component: Tui.Component, handlers: ActionRowHandlers) => Tui.Component;
  readonly packedHints: (
    items: readonly PackedHintItem[],
    options: PackedHintsOptions,
  ) => Tui.Component;
}

interface PackedSpan {
  readonly start: number;
  readonly end: number;
  readonly action: () => void;
}

function isInsideRow(event: Tui.TuiMouseEvent): boolean {
  return event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
}

function createRowMouseHandler(
  handlers: ActionRowHandlers,
): (event: Tui.TuiMouseEvent) => Tui.TuiMouseEventResult | undefined {
  let state: "idle" | "pressed" | "cancelled" = "idle";
  const handlePress = (event: Tui.TuiMouseEvent): Tui.TuiMouseEventResult | undefined => {
    if (event.button !== "left" || !isInsideRow(event)) {
      return;
    }
    state = "pressed";
    handlers.onPress?.();
    return { handled: true, render: handlers.onPress !== undefined };
  };
  const handleClick = (event: Tui.TuiMouseEvent): Tui.TuiMouseEventResult | undefined => {
    const wasCancelled = state === "cancelled";
    state = "idle";
    if (event.button !== "left" || !isInsideRow(event)) {
      return;
    }
    if (wasCancelled) {
      return { handled: true, render: false };
    }
    handlers.onClick();
    return { handled: true, render: true };
  };
  return (event) => {
    switch (event.type) {
      case "press":
        return handlePress(event);
      case "drag":
      case "release":
        if (state === "pressed" && !isInsideRow(event)) {
          state = "cancelled";
        }
        return;
      case "click":
        return handleClick(event);
      case "move":
      case "wheel":
        return;
    }
  };
}

function packHintSpans(
  tui: Pick<TuiActionPrimitives, "visibleWidth">,
  items: readonly PackedHintItem[],
  options: PackedHintsOptions,
): { readonly rendered: string; readonly width: number; readonly spans: readonly PackedSpan[] } {
  const budget = Number.isNaN(options.width) ? 0 : Math.max(0, Math.floor(options.width));
  const separator = options.separator ?? " · ";
  const separatorDisplay = options.separatorDisplay ?? separator;
  const sepWidth = tui.visibleWidth(separatorDisplay);
  const parts: string[] = [];
  const spans: PackedSpan[] = [];
  let cursor = 0;

  for (const item of items) {
    const shown = item.display ?? item.text;
    const itemWidth = tui.visibleWidth(shown);
    if (itemWidth === 0) {
      continue;
    }
    const start = spans.length === 0 ? 0 : cursor + sepWidth;
    const end = start + itemWidth;
    if (end > budget) {
      continue;
    }
    parts.push(shown);
    spans.push({ start, end, action: item.action });
    cursor = end;
  }

  return { rendered: parts.join(separatorDisplay), width: cursor, spans };
}

function spanAtColumn(
  spans: readonly PackedSpan[],
  renderedWidth: number,
  event: Tui.TuiMouseEvent,
): PackedSpan | undefined {
  if (event.y !== 0 || event.x < 0 || event.x >= Math.min(event.width, renderedWidth)) {
    return undefined;
  }
  return spans.find((span) => event.x >= span.start && event.x < span.end);
}

function createPackedHintsMouseHandler(
  spans: readonly PackedSpan[],
  renderedWidth: number,
): (event: Tui.TuiMouseEvent) => Tui.TuiMouseEventResult | undefined {
  let pressed: PackedSpan | "cancelled" | undefined;
  const handlePress = (event: Tui.TuiMouseEvent): Tui.TuiMouseEventResult | undefined => {
    if (event.button !== "left") {
      return;
    }
    const span = spanAtColumn(spans, renderedWidth, event);
    if (span === undefined) {
      return;
    }
    pressed = span;
    return { handled: true, render: false };
  };
  const handleClick = (event: Tui.TuiMouseEvent): Tui.TuiMouseEventResult | undefined => {
    const prior = pressed;
    pressed = undefined;
    if (event.button !== "left") {
      return;
    }
    const span = spanAtColumn(spans, renderedWidth, event);
    if (span === undefined) {
      return;
    }
    if (prior === "cancelled" || (prior !== undefined && prior !== span)) {
      return { handled: true, render: false };
    }
    span.action();
    return { handled: true, render: true };
  };
  return (event) => {
    switch (event.type) {
      case "press":
        return handlePress(event);
      case "drag":
      case "release":
        if (
          pressed !== undefined &&
          pressed !== "cancelled" &&
          spanAtColumn(spans, renderedWidth, event) !== pressed
        ) {
          pressed = "cancelled";
        }
        return;
      case "click":
        return handleClick(event);
      case "move":
      case "wheel":
        return;
    }
  };
}

/** Binds rendering helpers to one resolved pi-tui instance. */
export function createTuiActions(tui: TuiActionPrimitives): TuiActionHelpers {
  /** Keep metadata fields whole; only the primary label may be shortened. */
  const fitLabel = (
    primary: string,
    fields: readonly string[],
    width: number,
    separator: string,
  ): string => {
    let text = tui.truncateToWidth(primary, width, "…");
    let remaining = width - tui.visibleWidth(text);
    const separatorWidth = tui.visibleWidth(separator);
    for (const field of fields) {
      const used = separatorWidth + tui.visibleWidth(field);
      if (used <= remaining) {
        text += separator + field;
        remaining -= used;
      }
    }
    return text;
  };

  const actionText = (text: string, action: (column: number) => void): Tui.Component => {
    const component = new tui.TruncatedText(text, 0, 0);
    let state: "idle" | "pressed" | "cancelled" = "idle";
    const hit = (event: Tui.TuiMouseEvent): boolean =>
      event.y === 0 &&
      event.x >= 0 &&
      event.x < tui.visibleWidth(tui.truncateToWidth(text, event.width));
    return new tui.MouseRegion(component, (event) => {
      switch (event.type) {
        case "press":
          if (event.button === "left" && hit(event)) {
            state = "pressed";
            return { handled: true, render: false };
          }
          return;
        case "drag":
        case "release":
          if (state === "pressed" && !hit(event)) {
            state = "cancelled";
          }
          return;
        case "click": {
          const cancelled = state === "cancelled";
          state = "idle";
          if (event.button !== "left" || !hit(event)) {
            return;
          }
          if (!cancelled) {
            action(event.x);
          }
          return { handled: true, render: !cancelled };
        }
        case "move":
        case "wheel":
          return;
      }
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

  const actionRow = (component: Tui.Component, handlers: ActionRowHandlers): Tui.Component =>
    new tui.MouseRegion(component, createRowMouseHandler(handlers));

  const packedHints = (
    items: readonly PackedHintItem[],
    options: PackedHintsOptions,
  ): Tui.Component => {
    const packed = packHintSpans(tui, items, options);
    const component = new tui.TruncatedText(packed.rendered, 0, 0);
    return new tui.MouseRegion(
      component,
      createPackedHintsMouseHandler(packed.spans, packed.width),
    );
  };

  return { actionText, actionHints, actionRow, fitLabel, packedHints };
}
