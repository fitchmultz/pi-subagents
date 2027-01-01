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
interface HostTuiModules {
  "./index.js": typeof Tui;
  "./layout.js": typeof Layout;
  "./tui.js": typeof Dispatch;
}

function importHostTui<K extends keyof HostTuiModules>(file: K): Promise<HostTuiModules[K]> {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: resolve each known module from the same selected host TUI.
  const module: Promise<HostTuiModules[K]> = import(new URL(file, root).href);
  return module;
}

const [tui, layout, dispatch, sdk] = await Promise.all([
  importHostTui("./index.js"),
  importHostTui("./layout.js"),
  importHostTui("./tui.js"),
  loadSDK(sdkRoot),
]);
export const {
  Container,
  decodePrintableKey,
  HStack,
  Input,
  KeybindingsManager,
  matchesKey,
  MouseRegion,
  ProcessTerminal,
  ScrollView,
  setKeybindings,
  sliceByColumn,
  Text,
  TruncatedText,
  truncateToWidth,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  visibleWidth,
  VStack,
} = tui;
export const {
  AssistantMessageComponent,
  codemodeRenderers,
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
  SettingsManager,
  truncateToVisualLines,
} = sdk;
export const { actionText, actionHints, actionRow, fitLabel, packedHints } = createTuiActions(tui);
export const { renderLayoutFrame } = layout;
const { getLayoutBoxesAt, getScrollViewsAt } = layout;
const { dispatchMouseEvent } = dispatch;
export type { LayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";

export function scrollViewUnderMouse(
  frame: Layout.LayoutFrame,
  event: Tui.TuiMouseEvent,
): InstanceType<typeof ScrollView> | undefined {
  return getScrollViewsAt(frame, event.x, event.y).at(0);
}

export function dispatchLayoutMouse(
  component: Tui.Component,
  frame: Layout.LayoutFrame,
  event: Tui.TuiMouseEvent,
): ReturnType<typeof dispatchMouseEvent> {
  if (event.type === "wheel") {
    scrollViewUnderMouse(frame, event)?.scrollBy(event.wheelDelta ?? 0);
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
