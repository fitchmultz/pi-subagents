import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as tui from "@earendil-works/pi-tui";
import type { Launch } from "../../src/agent/contracts.ts";
import {
  filterAndGroupRows,
  type FilterAndGroupOptions,
  type ObserverFilter,
  type ObserverRow,
  type ObserverTheme,
} from "../../src/agent/observe-model.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import {
  agentObservationSocketPath,
  preparePrivateSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { usageLaunch } from "./agent-launch.ts";

export const now = new Date(2026, 0, 1, 12).getTime();

export function row(
  id: string,
  status: ObserverRow["status"] = "running",
  fields: Partial<ObserverRow> = {},
): ObserverRow {
  return { id, name: id, status, live: status === "running", createdAt: now - 60_000, ...fields };
}

export function groups(
  rows: readonly ObserverRow[],
  tab: ObserverFilter,
  options: Partial<Pick<FilterAndGroupOptions, "query" | "pinnedSettledIds">> = {},
): string[][] {
  return filterAndGroupRows({
    rows,
    tab,
    now,
    query: "",
    pinnedSettledIds: new Set(),
    ...options,
  }).map((group) => [group.label].concat(group.rows.map((item) => item.id)));
}

export function fixture(
  t: TestContext,
  onActivity?: () => void,
): { readonly base: string; readonly store: ObserverStore } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "obs-"));
  const store = new ObserverStore({ base, owner: "parent", onUpdate: () => undefined, onActivity });
  store.setActivityLimit(0);
  t.after(() => {
    store.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, store };
}

export function saveRun(base: string, id: string, createdAt: number, name?: string): string {
  const dir = path.join(base, id);
  const launch: Launch = {
    ...usageLaunch(path.join(dir, "session.jsonl")),
    id,
    rootId: id,
    ...(name === undefined ? {} : { name }),
    sessionId: `session-${id}`,
    createdAt,
    provider: "hosted",
    model: "alpha",
    thinking: "high",
    readOnly: true,
    context: "fork",
    cwd: base,
  };
  write(path.join(dir, "launch.json"), launch);
  return dir;
}

export function saveActor(base: string, id: string, createdAt: number): string {
  const dir = saveRun(base, id, createdAt);
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: id });
  return dir;
}

export function isolateObservationSockets(t: TestContext, base: string): void {
  const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
  process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(base, "ic");
  t.after(() => {
    if (previous === undefined) {
      delete process.env["PI_INTERCOM_RUNTIME_DIR"];
    } else {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
    }
  });
}

export const plainTheme: ObserverTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
  inverse: (text) => text,
};

export function mouse(
  component: Pick<tui.Component, "handleMouse">,
  type: tui.TuiMouseEventType,
  x: number,
  width: number,
  y = 0,
  button: tui.TuiMouseButton = "left",
): tui.TuiMouseEventResult | undefined {
  return component.handleMouse?.({
    type,
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

export class VirtualTerminal extends tui.ProcessTerminal {
  width: number;
  height: number;
  constructor(width = 120, height = 24) {
    super();
    this.width = width;
    this.height = height;
  }
  override get columns(): number {
    return this.width;
  }
  override get rows(): number {
    return this.height;
  }
  override start(): void {
    // Headless test terminal.
  }
  override stop(): void {
    // Headless test terminal.
  }
  override write(): void {
    // Headless test terminal.
  }
}

export function writeSessionJournal(dir: string, id: string, text: string): void {
  const file = path.join(dir, "session.jsonl");
  const records = [
    JSON.stringify({ type: "session", id: `session-${id}`, version: 3 }),
    JSON.stringify({
      type: "message",
      id: `m-${id}`,
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text }], timestamp: now },
    }),
  ];
  fs.writeFileSync(file, `${records.join("\n")}\n`);
}

export function saveSettledRun(base: string, id: string, createdAt: number, text: string): string {
  const dir = saveRun(base, id, createdAt);
  writeSessionJournal(dir, id, text);
  write(path.join(dir, "result.json"), {
    id,
    owner: "parent",
    status: "completed",
    endedAt: createdAt + 1000,
    telemetry: { turns: 2, compactions: 1, costUsd: 0.12 },
  });
  return dir;
}

export async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await delay(15);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

export async function observationSocket(
  t: TestContext,
  token: string,
): Promise<PromiseWithResolvers<net.Socket>> {
  const endpoint = preparePrivateSocketPath(agentObservationSocketPath(token));
  const incoming = Promise.withResolvers<net.Socket>();
  const server = net.createServer((socket) => {
    socket.resume();
    t.after(() => socket.destroy());
    incoming.resolve(socket);
  });
  t.after(() => server.close());
  server.listen(endpoint);
  await once(server, "listening");
  fs.chmodSync(endpoint, 0o600);
  return incoming;
}
