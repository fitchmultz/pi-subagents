import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  Container,
  ProcessTerminal,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type * as sdk from "@earendil-works/pi-coding-agent";
import { write } from "../../src/agent/storage.ts";
import type { ObserverTranscript } from "../../src/agent/observe-transcript.ts";

// These tests exercise an already-configured Pi, not the first-run fullscreen overlay.
export const observerSettings = { quietStartup: true, theme: "dark", radiusIntroShown: true };

export function components(component: Component): Component[] {
  return [
    component,
    ...(component instanceof Container ? component.children.flatMap(components) : []),
  ];
}

export function observesNativeProgress(
  component: Component,
): component is Container & Pick<ObserverTranscript, "observe" | "version"> {
  return (
    component instanceof Container &&
    "observe" in component &&
    typeof component.observe === "function" &&
    "version" in component &&
    typeof component.version === "number"
  );
}

export class CaptureTerminal extends ProcessTerminal {
  output = "";
  input?: ((data: string) => void) | undefined;
  resize?: (() => void) | undefined;
  width = 100;
  height = 32;
  override get columns(): number {
    return this.width;
  }
  override get rows(): number {
    return this.height;
  }
  override start(input: (data: string) => void, resize: () => void): void {
    this.input = input;
    this.resize = resize;
  }
  override stop(): void {
    this.input = undefined;
    this.resize = undefined;
  }
  override write(data: string): void {
    this.output = (this.output + data).slice(-1048576);
  }
  override moveBy(lines: number): void {
    this.write(`\x1b[${Math.abs(lines)}${lines < 0 ? "A" : "B"}`);
  }
  override hideCursor(): void {
    this.write("\x1b[?25l");
  }
  override showCursor(): void {
    this.write("\x1b[?25h");
  }
  override clearLine(): void {
    this.write("\x1b[K");
  }
  override clearFromCursor(): void {
    this.write("\x1b[J");
  }
  override clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }
  override setTitle(title: string): void {
    this.write(`\x1b]0;${title}\x07`);
  }
  override setProgress(active: boolean): void {
    this.write(`\x1b]9;4;${active ? 3 : 0}\x07`);
  }
  override async drainInput(): Promise<void> {
    return Promise.resolve();
  }
  send(data: string): void {
    this.input?.(data);
  }
  click(screen: TuiAltScreen, text: string, rowText = text): void {
    const rows = screen.getScreenLines().map(stripTerminalSequences);
    const y = rows.findIndex((row) => row.includes(rowText) && row.includes(text));
    assert.ok(y >= 0, `visible mouse target: ${text}\n${rows.join("\n")}`);
    const targetRow = rows[y];
    assert.ok(targetRow !== undefined, `visible mouse target row: ${text}`);
    const x = visibleWidth(targetRow.slice(0, targetRow.indexOf(text)));
    this.clickAt(x, y);
  }
  clickAt(x: number, y: number): void {
    this.send(`\x1b[<0;${x + 1};${y + 1}M`);
    this.send(`\x1b[<0;${x + 1};${y + 1}m`);
  }
  setSize(width: number, height?: number): void {
    this.width = width;
    if (height !== undefined) {
      this.height = height;
    }
    this.resize?.();
  }
  text(): string {
    return stripTerminalSequences(this.output);
  }
  clear(): void {
    this.output = "";
  }
}
export async function until(
  check: () => boolean,
  reason: string,
  detail?: () => string,
  timeout = 15000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, `${reason}\n${detail?.() ?? ""}`);
    await delay(20);
  }
}
export async function waitForCompletionTurn(session: sdk.AgentSession, id: string): Promise<void> {
  await until(
    () =>
      session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "agent-completion" &&
            typeof entry.details === "object" &&
            entry.details !== null &&
            "id" in entry.details &&
            entry.details.id === id,
        ),
    `asynchronous child ${id} completion reaches the parent`,
  );
  await session.waitForIdle();
}

export function restoreEnvironment(prior: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

export function publishUnavailable(options: { directory: string; launch: object }): void {
  const { directory, launch } = options;
  write(path.join(directory, "launch.json"), {
    ...launch,
    id: "foreign-owner",
    rootId: "foreign-owner",
    owner: "another-native-parent",
  });
}

export async function rejectUnavailableSelection(options: {
  terminal: CaptureTerminal;
  screen: TUI | undefined;
  directory: string;
  launch: object;
  content: string;
  reconcile?: () => void;
}): Promise<void> {
  const { terminal, screen, directory, content } = options;
  if (!(screen instanceof TuiAltScreen)) {
    return;
  }
  const shown = () => screen.getScreenLines().map(stripTerminalSequences).join("\n");
  const unavailableId = path.basename(directory);
  publishUnavailable(options);
  options.reconcile?.();
  await until(
    () => shown().includes("Issues 1"),
    "the workbench counts the unavailable run as an issue",
    shown,
  );
  assert.match(shown(), /◉ Active\b/u);
  assert.ok(!shown().includes(unavailableId), "a never-active unavailable run stays out of Active");

  terminal.send("3");
  await until(
    () => shown().includes("◉ All") && shown().includes(unavailableId),
    "All shows the unavailable run",
    shown,
  );
  assert.ok(shown().includes(content), "switching to All retains the healthy reading");
  terminal.click(screen, unavailableId);
  await until(
    () => shown().includes("Saved child metadata is unavailable or belongs to another parent."),
    "the rejected selection displays its error",
    shown,
  );
  assert.ok(shown().includes(content), "failed selection keeps the healthy reading on screen");
  fs.rmSync(directory, { recursive: true });
  options.reconcile?.();
  await until(
    () => shown().includes("Issues 0") && !shown().includes(unavailableId),
    "the unavailable run disappears after removal",
    shown,
  );
}
