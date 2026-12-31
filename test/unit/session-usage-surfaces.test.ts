import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import agents from "../../src/agent/index.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { buildTopBar } from "../../src/agent/observe-chrome.ts";
import { Input } from "../../src/agent/observe-layout.ts";
import type { ObserverTheme } from "../../src/agent/observe-model.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import {
  formatSessionUsageSummary,
  collectSubagentSessionUsage,
} from "../../src/agent/session-usage.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { formatCompactTokens, formatCompactUsd } from "../../src/durable/usage-format.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { numberValue, record, records } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  assistantUsageEntry as assistantEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal as writeJournal,
} from "../support/usage-journal-fixture.ts";

await test("compact usage promotes a unit at its rounding boundary", () => {
  assert.equal(formatCompactTokens(999_949, "token"), "999.9K tokens");
  assert.equal(formatCompactTokens(999_950, "token"), "1.0M tokens");
  assert.equal(formatCompactTokens(999_949_999, "token"), "999.9M tokens");
  assert.equal(formatCompactTokens(999_950_000, "token"), "1.0B tokens");
  assert.equal(formatCompactUsd(0.00994), "$0.0099");
  assert.equal(formatCompactUsd(0.00996), "$0.01");
});

await test("agents extension registers session_usage hook and reports read-only spend for main sessions only", async (t) => {
  const agentDir = getPiAgentDir();
  const manager = SessionManager.inMemory(process.cwd());
  const owner = manager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager: manager,
    configure: agents,
  });
  deferCleanup(t, async () => {
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await native.dispose();
  });

  const handlers = native.extensions.flatMap((ext) => ext.handlers.get("session_usage") ?? []);
  assert.equal(handlers.length, 1, "expected exactly one registered session_usage handler");
  const [handler] = handlers;
  assert.ok(handler !== undefined);

  const emitSessionUsage = async () => {
    const raw: unknown = await handler({ type: "session_usage" }, native.context);
    return record(raw);
  };

  // Empty session returns empty sources without creating owner directory.
  assert.deepEqual(records((await emitSessionUsage())["sources"]), []);
  assert.equal(fs.existsSync(base), false);

  // Add a child journal under this owner and verify session_usage reports it.
  const childDir = runDirectory(base, "run-hook-1");
  writeJournal(path.join(childDir, "child.jsonl"), [
    { type: "session", version: 3, id: "child-hook-1" },
    assistantEntry("h1", makeUsage({ input: 500, output: 100, cost: { total: 0.75 } })),
  ]);

  const reported = records((await emitSessionUsage())["sources"]);
  assert.equal(reported.length, 1);
  const firstSource = reported[0];
  assert.ok(firstSource !== undefined);
  assert.equal(firstSource["id"], "subagents");
  assert.equal(firstSource["runs"], 1);
  const firstRow = records(firstSource["rows"])[0];
  assert.ok(firstRow !== undefined);
  assert.ok(
    Math.abs(numberValue(record(record(firstRow["usage"])["cost"])["total"]) - 0.75) < 1e-9,
  );

  // In toolHost mode, session_usage returns empty sources.
  await native.session.extensionRunner.emit(
    Object.assign(
      { type: "session_start" as const, reason: "startup" as const },
      { toolHost: true },
    ),
  );
  assert.deepEqual(records((await emitSessionUsage())["sources"]), []);
});

await test("/agents top bar and ObserverStore surface aggregate session usage rollup cleanly across widths", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-obs";
  const childDir = runDirectory(base, "run-obs-1");
  const childJournal = path.join(childDir, "child.jsonl");
  writeJournal(childJournal, [
    { type: "session", version: 3, id: "child-obs-1" },
    assistantEntry(
      "o1",
      makeUsage({
        input: 1_000_000,
        output: 200_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_200_000,
        cost: { total: 4.25 },
      }),
    ),
    // Intercom-wake turn not in result.json still shows up in /agents rollup!
    assistantEntry(
      "o2",
      makeUsage({
        input: 800_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 800_000,
        cost: { total: 0.75 },
      }),
    ),
  ]);
  write(path.join(childDir, "launch.json"), {
    ...usageLaunch(childJournal),
    id: "run-obs-1",
    rootId: "run-obs-1",
    owner,
    sessionId: "child-obs-1",
  });

  let usageResolved: (() => void) | undefined;
  const usageReady = new Promise<void>((resolve) => {
    usageResolved = resolve;
  });
  const store = new ObserverStore({
    owner,
    base,
    onUpdate: () => {
      if (store.usageSummary().length > 0) {
        usageResolved?.();
      }
    },
  });
  deferCleanup(t, () => store.dispose());
  store.setUsageTracking(true);
  await store.scanNow("invalidate");
  // Inventory rows are already visible without waiting on the background spend scan.
  assert.equal(store.allRows().length, 1);
  await usageReady;
  assert.equal(store.usageSummary(), "$5.00 · 2.0M tok");

  const theme: ObserverTheme = {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    italic: (text) => text,
    inverse: (text) => text,
  };
  const searchInput = new Input({ prompt: "/ " });
  const renderTopBar = (width: number, usageSummary: string) => {
    const lines = buildTopBar({
      width,
      theme,
      tab: "all",
      counts: { active: 0, attention: 0, all: 1 },
      usageSummary,
      checking: false,
      error: "",
      searching: false,
      searchQuery: "",
      searchInput,
      onSelectTab: () => undefined,
      onOpenSearch: () => undefined,
    }).render(width);
    assert.equal(lines.length, 1);
    const [line] = lines;
    assert.ok(line !== undefined);
    assert.ok(visibleWidth(line) <= width, `top bar exceeded width ${width}: ${line}`);
    return stripTerminalSequences(line);
  };

  const wide = renderTopBar(120, "$5.00 · 2.0M tok");
  assert.match(wide, /\$5\.00 · 2\.0M tok/);
  assert.match(wide, /\[\/\]/);

  // Narrow pane stays within width without overflowing or breaking tabs/search trigger.
  const narrow = renderTopBar(50, "$5.00 · 2.0M tok");
  assert.match(narrow, /\[\/\]/);

  assert.equal(
    formatSessionUsageSummary({
      id: "subagents",
      label: "Subagents",
      rows: [
        {
          provider: "openai",
          model: "gpt-6.3-astra",
          usage: makeUsage({ totalTokens: 222_400_000, cost: { total: 47.09 } }),
        },
      ],
      partial: true,
    }),
    "~$47.09 · 222.4M tok",
  );
  assert.equal(
    formatSessionUsageSummary({
      id: "subagents",
      label: "Subagents",
      rows: [],
      partial: true,
    }),
    "usage partial",
  );
});

await test("forking an in-memory parent bills only child work without a parentSession header", async (t) => {
  const memAgentDir = usageTempDir(t);
  const memCwd = usageTempDir(t);
  const memParent = SessionManager.inMemory(memCwd);
  const memFixture = await createNativeSessionFixture({
    cwd: memCwd,
    agentDir: memAgentDir,
    sessionManager: memParent,
  });
  deferCleanup(t, () => memFixture.dispose());
  memParent.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "parent turn" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-6.3-astra",
    usage: makeUsage({ cost: { total: 5.0 } }),
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const memOwner = memParent.getSessionId();
  const memBase = ownerDirectory(memAgentDir, memOwner);
  fs.mkdirSync(memBase, { recursive: true });
  const launched = await prepareLaunch({
    input: { prompt: "child task", context: "fork" },
    context: memFixture.context,
    base: memBase,
    owner: memOwner,
    agentDir: memAgentDir,
    executionCwd: memCwd,
    thinking: "off",
    signal: undefined,
  });
  // Confirm launch.ts truly omitted parentSession in the written header for an in-memory parent.
  const rawFirstLine = fs.readFileSync(launched.sessionFile, "utf8").split("\n")[0] ?? "";
  const parsedHeader = record(JSON.parse(rawFirstLine));
  assert.equal(parsedHeader["parentSession"], undefined);
  // Append the child's own $0.50 turn to the real forked journal.
  fs.appendFileSync(
    launched.sessionFile,
    `${JSON.stringify(assistantEntry("child-new-1", makeUsage({ cost: { total: 0.5 } })))}\n`,
  );
  const memRes = await collectSubagentSessionUsage({
    base: memBase,
    owner: memOwner,
    sessionManager: memParent,
  });
  assert.ok(Math.abs((memRes.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.5) < 1e-9);
});
await test("open /agents ObserverStore refreshes spend when a settled child wakes via Intercom", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-open-wake";
  const childDir = runDirectory(base, "run-settled-wake");
  const childJournal = path.join(childDir, "child.jsonl");
  writeJournal(childJournal, [
    { type: "session", version: 3, id: "child-settled-wake" },
    assistantEntry("sw1", makeUsage({ totalTokens: 100_000, cost: { total: 1.0 } })),
  ]);
  write(path.join(childDir, "launch.json"), {
    ...usageLaunch(childJournal),
    id: "run-settled-wake",
    rootId: "run-settled-wake",
    owner,
    sessionId: "child-settled-wake",
  });
  write(path.join(childDir, "result.json"), {
    id: "run-settled-wake",
    owner,
    status: "completed",
    endedAt: Date.now(),
  });

  let waitTarget = "$1.00";
  let notifyMatch: (() => void) | undefined;
  const waitForUsage = (expected: string, message: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        notifyMatch = undefined;
        reject(new Error(message));
      }, 5_000);
      waitTarget = expected;
      notifyMatch = () => {
        clearTimeout(timer);
        notifyMatch = undefined;
        resolve();
      };
    });
  const store = new ObserverStore({
    owner,
    base,
    onUpdate: () => {
      if (store.usageSummary().startsWith(waitTarget)) {
        notifyMatch?.();
      }
    },
  });
  deferCleanup(t, () => store.dispose());

  const firstReady = waitForUsage("$1.00", "expected initial usage refresh");
  store.setUsageTracking(true);
  await store.scanNow("invalidate");
  assert.equal(store.needsRefresh, true);
  await firstReady;
  assert.equal(store.usageSummary(), "$1.00 · 100.0K tok");

  // Settled child wakes via Intercom and writes a new turn while /agents stays open.
  const secondReady = waitForUsage("$2.50", "expected wake-triggered usage refresh");
  fs.appendFileSync(
    childJournal,
    `${JSON.stringify(assistantEntry("sw2", makeUsage({ totalTokens: 150_000, cost: { total: 1.5 } })))}\n`,
  );
  store.recoverActivity();
  await secondReady;
  assert.equal(store.usageSummary(), "$2.50 · 250.0K tok");

  store.setUsageTracking(false);
  assert.equal(store.needsRefresh, false);
});
