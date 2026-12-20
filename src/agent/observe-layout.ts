import { findPackageJSON } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type * as Tui from "@earendil-works/pi-tui";
import type * as Layout from "@earendil-works/pi-tui/dist/layout.js";
import type * as Dispatch from "@earendil-works/pi-tui/dist/tui.js";
import { createTuiActions } from "../shared/tui-action-factory.ts";
import { loadSDK, packageRoot } from "./host.ts";

// Runtime values in lazy-only viewer modules come from the selected host's files.
// A bare import would resolve against whatever node_modules exist when /agents first opens.
// Jiti aliases the pi-tui root to an index file, so submodule URLs must resolve here too.
const sdkRoot = packageRoot();
const manifest = findPackageJSON("@earendil-works/pi-tui", path.join(sdkRoot, "dist/index.js"));
if (manifest === undefined) {
  throw new Error("Cannot locate the native Pi TUI package.");
}
const root = pathToFileURL(path.join(path.dirname(manifest), "dist/index.js"));
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: resolve the selected host TUI, not a second package instance.
const tuiPromise: Promise<typeof Tui> = import(root.href);
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: layout must share the selected host TUI instance.
const layoutPromise: Promise<typeof Layout> = import(new URL("./layout.js", root).href);
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: dispatch must share the selected host TUI instance.
const dispatchPromise: Promise<typeof Dispatch> = import(new URL("./tui.js", root).href);
const [tui, layout, dispatch, sdk] = await Promise.all([
  tuiPromise,
  layoutPromise,
  dispatchPromise,
  loadSDK(sdkRoot),
]);
export const {
  Box,
  Container,
  decodePrintableKey,
  fuzzyFilter,
  HStack,
  Input,
  Key,
  KeybindingsManager,
  matchesKey,
  MouseRegion,
  ProcessTerminal,
  ScrollView,
  setKeybindings,
  Spacer,
  Text,
  TruncatedText,
  truncateToWidth,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
} = tui;
export const {
  AssistantMessageComponent,
  ToolExecutionComponent,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getMarkdownTheme,
  initTheme,
  rawKeyHint,
  SettingsManager,
} = sdk;
export const { actionText, actionHints, actionRow, packedHints } = createTuiActions(tui);
export const { renderLayoutFrame, getLayoutBoxesAt, getScrollViewsAt } = layout;
export const { dispatchMouseEvent } = dispatch;
export type { LayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";

export function dispatchLayoutMouse(
  component: Tui.Component,
  frame: Layout.LayoutFrame,
  event: Tui.TuiMouseEvent,
): ReturnType<typeof dispatchMouseEvent> {
  if (event.type === "wheel") {
    getScrollViewsAt(frame, event.x, event.y)
      .at(0)
      ?.scrollBy(event.wheelDelta ?? 0);
    return {
      handled: true,
      target: {
        component,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
  }
  for (const box of getLayoutBoxesAt(frame, event.x, event.y)) {
    if (box.children.length > 0 || box.component === component) {
      continue;
    }
    const result = dispatchMouseEvent(box.component, {
      ...event,
      x: event.x - box.rect.x,
      y: event.y - box.rect.y,
      width: box.rect.width,
      height: box.rect.height,
    });
    if (result) {
      return result;
    }
  }
  return undefined;
}
