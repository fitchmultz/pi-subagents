import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createEventBus,
  SessionManager,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
  type SessionCompactFailedEvent,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  allocateCompletionBudgets,
  computeWaveBudget,
  formatCompletionOutput,
} from "../../src/agent/completion-budget.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { subagentBackgroundWork } from "../../src/agent/background-work.ts";
import agents from "../../src/agent/index.ts";
import {
  completionDelivery,
  hold,
  notifications,
  settle,
  type Completion,
} from "../../src/agent/notifications.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { runsSchema } from "../../src/agent/tool-schemas.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { readMessageText } from "../../src/shared/message-text.ts";
import { readOutputPage } from "../../src/shared/output-page.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
const KiB = 1024;

function reports(t: TestContext) {
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.inMemory(process.cwd());
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => {
    settle(owner, false);
    fs.rmSync(base, { recursive: true, force: true });
  });
  let sequence = 0;
  function finish(output: string) {
    const id = `report-${++sequence}`;
    const dir = runDirectory(base, id);
    const launch = {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      name: `Child ${sequence}`,
    };
    write(path.join(dir, "launch.json"), launch);
    const file = path.join(dir, "output.txt");
    fs.writeFileSync(file, output);
    write(path.join(dir, "result.json"), { owner, id, status: "completed", endedAt: sequence });
    return { file, launch, output };
  }
  const scan = (availableBytes?: number, unconsumedBytes = 0) =>
    notifications({ sessionManager }, base, owner, {
      waveBudget:
        availableBytes === undefined
          ? undefined
          : { availableBytes, hasReports: unconsumedBytes > 0 },
    });
  return { agentDir, base, owner, sessionManager, finish, scan };
}

const compaction = { enabled: true, reserveTokens: 30_000, keepRecentTokens: 12_000 };

nodeTest("waves share pre-compaction room with the parent and debit dispatched bytes once", () => {
  const usage = { contextWindow: 100_000, tokens: 50_000 };
  assert.equal(computeWaveBudget(usage, 4_000, compaction), 36_000);
  assert.equal(computeWaveBudget(usage, 0, { ...compaction, enabled: false }), 100_000);
  assert.equal(computeWaveBudget({ ...usage, tokens: null }, 0, compaction), 116_000);
  assert.equal(computeWaveBudget(undefined, 20 * KiB, compaction), 76 * KiB);
  assert.equal(computeWaveBudget({ ...usage, contextWindow: 0 }, 0, compaction), 96 * KiB);
  assert.equal(computeWaveBudget(usage, 50_000, compaction), 0);
});

nodeTest("only the first report on an empty turn gets a progress floor at rollover", () => {
  const availableBytes = computeWaveBudget(
    { contextWindow: 100_000, tokens: 90_000 },
    0,
    compaction,
  );
  assert.equal(availableBytes, 0);
  const sizes = [40 * KiB, 40 * KiB];
  assert.deepEqual(allocateCompletionBudgets(sizes, { availableBytes, hasReports: false }), [
    32 * KiB,
  ]);
  assert.deepEqual(allocateCompletionBudgets(sizes, { availableBytes, hasReports: true }), []);
});

nodeTest("a million-token window delivers multiple full-size reports without a wave cap", (t) => {
  const budget = computeWaveBudget({ contextWindow: 1_000_000, tokens: 100_000 }, 0, compaction);
  assert.equal(budget, 1_740_000);
  const { finish, scan } = reports(t);
  for (const letter of ["a", "b", "c", "d"]) {
    finish(letter.repeat(96 * KiB));
  }
  const { notices, deferredCount } = scan(budget);
  assert.equal(deferredCount, 0);
  assert.deepEqual(
    notices.map((notice) => notice.inlineBytes),
    Array<number>(4).fill(96 * KiB),
  );
});

nodeTest(
  "52 and 85 KiB single reports are inline once, without a gap or a second copy in details",
  (t) => {
    for (const size of [52, 85]) {
      const { finish, scan } = reports(t);
      const { output, file } = finish("first line\n".padEnd(size * KiB, "x"));
      const [notice] = scan(192 * KiB).notices;
      assert.ok(notice);
      const { content, details } = notice.message;
      const page = record(record(details)["page"]);
      assert.equal(record(details)["reportVersion"], 1);
      assert.equal(record(details)["outputFile"], file);
      assert.equal(readMessageText(content, page), output);
      assert.equal(page["truncated"], false);
      assert.equal(page["nextOffset"], size * KiB);
      assert.doesNotMatch(text(content), /\[Omitted/u);
      assert.doesNotMatch(JSON.stringify(details), /first line/u);
    }
  },
);

nodeTest(
  "whole-first waves leave a deterministic unpublished suffix and unpaced hosts receive every report",
  (t) => {
    const { finish, scan, sessionManager } = reports(t);
    const outputs = Array.from({ length: 6 }, (_, i) => finish(`${i}`.repeat(50 * KiB)));
    assert.equal(scan().notices.length, 6);
    for (const wave of [0, 1]) {
      const { notices, deferredCount } = scan(160 * KiB);
      assert.equal(deferredCount, wave === 0 ? 3 : 0);
      assert.equal(notices.length, 3);
      for (const [i, { message, inlineBytes }] of notices.entries()) {
        const page = record(record(message.details)["page"]);
        assert.equal(page["truncated"], false);
        assert.equal(inlineBytes, 50 * KiB);
        assert.equal(readMessageText(message.content, page), outputs[wave * 3 + i]?.output);
        if (wave === 0 && i === 2) {
          assert.ok(
            text(message.content).endsWith(
              "[3 more completed runs queued; remaining reports will deliver automatically on the next turn.]",
            ),
          );
        } else {
          assert.doesNotMatch(text(message.content), /remaining reports/u);
        }
        sessionManager.appendCustomMessageEntry(
          message.customType,
          message.content,
          true,
          message.details,
        );
      }
      assert.equal(scan(10 * KiB, 150 * KiB).notices.length, 0);
    }
    assert.equal(scan().notices.length, 0);
  },
);

nodeTest("ten 2 KiB reports and two 45 KiB reports fit whole in one wave", (t) => {
  const { finish, scan } = reports(t);
  for (const size of [...Array<number>(10).fill(2), 45, 45]) {
    finish("x".repeat(size * KiB));
  }
  const { notices, deferredCount } = scan(128 * KiB);
  assert.equal(deferredCount, 0);
  assert.equal(notices.length, 12);
  assert.equal(
    notices.reduce((sum, notice) => sum + (notice.inlineBytes ?? 0), 0),
    110 * KiB,
  );
  for (const notice of notices) {
    assert.equal(record(record(notice.message.details)["page"])["truncated"], false);
  }
});

nodeTest(
  "140 KiB report preserves its conclusion and bounded inspect reconstructs exactly the missing bytes",
  (t) => {
    const { finish, scan, base } = reports(t);
    const output = "雪😀\n".repeat(17_918) + "Conclusion: done";
    const raw = Buffer.from(output);
    assert.equal(raw.length, 140 * KiB);
    const { launch, file } = finish(output);
    const [notice] = scan(192 * KiB).notices;
    assert.ok(notice);
    const details = record(notice.message.details);
    assert.equal(details["outputFile"], file);
    const page = record(details["page"]);
    const { nextOffset: headEnd, tailOffset: tailStart } = page;
    assert.ok(typeof headEnd === "number" && typeof tailStart === "number");
    assert.equal(page["truncated"], true);
    assert.equal(raw[headEnd - 1], 10);
    assert.equal(raw[tailStart - 1], 10);
    const gap = `\n\n[Omitted middle bytes ${headEnd}-${tailStart - 1} (${tailStart - headEnd} of ${raw.length} bytes total). Full file: ${file} | Unread middle: agent_runs inspect id=${launch.id} offset=${headEnd} endOffset=${tailStart}]\n\n`;
    const [head, tail] = text(readMessageText(notice.message.content, page)).split(gap);
    assert.equal(head, raw.subarray(0, headEnd).toString());
    assert.equal(tail, raw.subarray(tailStart).toString());
    assert.ok(text(notice.message.content).endsWith("Conclusion: done"));
    const parts = [head];
    let offset = headEnd;
    while (offset < tailStart) {
      const reply = renderInspection(base, launch, undefined, {
        offset,
        endOffset: tailStart,
        length: 8192,
      });
      const body = record(record(reply.details)["output"]);
      const chunk = text(body["text"]);
      assert.ok(chunk.length > 0);
      const end = offset + Buffer.byteLength(chunk);
      assert.ok(end <= tailStart);
      assert.equal(body["size"], raw.length);
      const header = `Agent run ${launch.id} (Child 1) · bytes ${offset}-${end - 1} of ${raw.length} · ${file}`;
      const content = text(reply.content[0]?.text);
      assert.ok(content.startsWith(`${header}\n${chunk}`));
      if (end < tailStart) {
        assert.equal(body["nextOffset"], end);
        assert.ok(
          content.endsWith(
            `continue with agent_runs inspect id=${launch.id} offset=${end} endOffset=${tailStart}]`,
          ),
        );
      } else {
        assert.equal(body["nextOffset"], undefined);
        assert.equal(content, `${header}\n${chunk}`);
      }
      parts.push(chunk);
      offset = end;
    }
    assert.equal([...parts, tail].join("") === output, true);
  },
);

nodeTest("line-snapped excerpts preserve literal Markdown and exact file cursors", (t) => {
  const head = "```ts\n" + "雪".repeat(210) + "\n";
  const middle = "x".repeat(999) + "\n";
  const tail = "😀".repeat(80) + "\n```\nDone.";
  const { file } = reports(t).finish(head + middle + tail);
  const { page, text: body, inlineBytes } = formatCompletionOutput(file, "id", 1000);
  assert.deepEqual(page, {
    offset: 0,
    nextOffset: 637,
    tailOffset: 1637,
    size: 1967,
    truncated: true,
  });
  const gap = `\n\n[Omitted middle bytes 637-1636 (1000 of 1967 bytes total). Full file: ${file} | Unread middle: agent_runs inspect id=id offset=637 endOffset=1637]\n\n`;
  assert.equal(body, head + gap + tail);
  assert.equal(inlineBytes, Buffer.byteLength(body));
});

nodeTest("tiny omissions stay whole and minified output keeps clean UTF-8 boundaries", (t) => {
  const { file } = reports(t).finish("😀".repeat(1024 + 64));
  for (const budget of [0, 1]) {
    assert.ok(formatCompletionOutput(file, "id", budget).page.truncated);
  }
  const single = "😀".repeat(1024 + 64);
  assert.equal(formatCompletionOutput(file, "id", 4096).text, single);
  fs.appendFileSync(file, "!");
  // The full path makes the notice longer than the bytes it would replace.
  assert.equal(formatCompletionOutput(file, "id", 4096).text, single + "!");
  fs.appendFileSync(file, "!".repeat(1024));
  const split = formatCompletionOutput(file, "id", 4096);
  assert.equal(split.page.truncated, true);
  assert.doesNotMatch(split.text, /�/u);
  assert.equal(split.page.nextOffset % 4, 0);
  assert.equal((split.page.tailOffset ?? -1) % 4, 0);
});

nodeTest("a stray continuation byte preserves the true excerpt boundaries", (t) => {
  const { file } = reports(t).finish("");
  const raw = Buffer.concat([
    Buffer.from([0x80]),
    Buffer.alloc(Math.floor(4096 * 0.65) - 1, 0x61),
    Buffer.from("line\n".repeat(1200) + "Conclusion."),
  ]);
  fs.writeFileSync(file, raw);
  const { page, text: content } = formatCompletionOutput(file, "id", 4096);
  assert.equal(page.offset, 1);
  assert.equal(page.nextOffset, Math.floor(4096 * 0.65));
  assert.match(content, /endOffset=\d+\]\n\nline\n/u);
  assert.ok(content.endsWith("Conclusion."));
});

nodeTest("bounded UTF-8 reads never cross a partial scalar or loop at the exclusive bound", (t) => {
  const { file } = reports(t).finish("x😀雪tail");
  const short = readOutputPage(file, { offset: 0, endOffset: 3 });
  assert.equal(short.text, "x");
  assert.equal(short.size, 12);
  assert.equal(short.nextOffset, undefined);
  assert.equal(short.truncated, false);
  assert.equal(readOutputPage(file, { offset: 5, endOffset: 4 }).text, "");
  assert.equal(readOutputPage(file, { offset: 5, endOffset: 90 }).text, "雪tail");
});

nodeTest("Pi and MCP agree on the exclusive end and 50 KiB inspect request limit", () => {
  assert.equal(record(runsSchema.properties.endOffset)["minimum"], 1);
  assert.equal(record(runsSchema.properties.length)["maximum"], 51200);
  const parse = (endOffset: number, length: number) =>
    parseExternalToolCall({
      name: "agent_runs",
      arguments: { action: "inspect", id: "r", offset: 1, endOffset, length },
    });
  assert.equal(parse(2, 51200).ok, true);
  assert.equal(parse(0, 51200).ok, false);
  assert.equal(parse(2, 51201).ok, false);
});

async function attached(t: TestContext, beforeSettle?: () => Promise<void>) {
  const fixture = reports(t);
  const { agentDir, sessionManager } = fixture;
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
    configure(pi) {
      agents(pi);
      if (beforeSettle !== undefined) {
        pi.on("agent_before_settle", beforeSettle);
      }
    },
  });
  const { session } = native;
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await native.dispose();
  });
  const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
  assert.ok(tool);
  const inspect = (id: string) => tool.execute(id, { action: "inspect", id, length: 8 });
  return { ...fixture, ...native, inspect };
}

nodeTest(
  "Pi automatically drains six 50 KiB reports in two turns with no new file events or manual reads",
  async (t) => {
    const { session, pi, faux, finish, sessionManager } = await attached(t);
    const model = faux.getModel();
    session.settingsManager.applyOverrides({
      compaction: {
        enabled: true,
        reserveTokens: 64_000,
        modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: 40_000 } },
      },
    });
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 200_000,
      tokens: 80_000,
      percent: 40,
    }));
    const sends = t.mock.method(pi, "sendMessage");
    faux.setResponses([
      fauxAssistantMessage("First wave received."),
      fauxAssistantMessage("All received."),
    ]);
    const ids = Array.from({ length: 6 }, (_, i) => finish(`${i}`.repeat(50 * KiB)).launch.id);
    await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    await t.waitFor(() => assert.equal(faux.state.callCount, 2));
    await session.waitForIdle();
    const entries = sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.equal(entries.length, 6);
    assert.deepEqual(
      sends.mock.calls.map(({ arguments: [message] }) => record(message.details)["id"]),
      ids,
    );
    assert.deepEqual(
      sends.mock.calls.map(({ arguments: [, options] }) => options?.triggerTurn),
      [false, false, true, false, false, true],
    );
    for (const {
      arguments: [message],
    } of sends.mock.calls) {
      assert.equal(record(record(message.details)["page"])["truncated"], false);
    }
  },
);

function compactEvent(willRetry: boolean): SessionCompactEvent {
  return {
    type: "session_compact",
    fromExtension: false,
    reason: willRetry ? "overflow" : "threshold",
    willRetry,
    compactionEntry: {
      type: "compaction",
      id: "compaction",
      parentId: null,
      timestamp: new Date().toISOString(),
      summary: "summary",
      firstKeptEntryId: "first",
      tokensBefore: 95_000,
    },
  };
}

function beforeCompactEvent(): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: "first",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 95_000,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 20_000 },
    },
    branchEntries: [],
    reason: "threshold",
    willRetry: false,
    signal: new AbortController().signal,
  };
}

nodeTest(
  "a busy parent defers the second wave through agent_end and threshold compaction until settled",
  async (t) => {
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { session, pi, faux, finish, inspect } = await attached(t, () => {
      reached.resolve(undefined);
      return release.promise;
    });
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    const sent = t.mock.method(pi, "sendMessage");
    faux.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
    finish("a".repeat(24 * KiB));
    const id = finish("b".repeat(24 * KiB)).launch.id;
    try {
      await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
      await reached.promise;
      assert.equal(session.isIdle, false);
      await inspect(id);
      assert.equal(sent.mock.callCount(), 1, "agent_end did not release the next wave");
      await session.extensionRunner.emit(compactEvent(false));
      await inspect(id);
      assert.equal(sent.mock.callCount(), 1, "busy compaction did not release the next wave");
    } finally {
      release.resolve(undefined);
    }
    await t.waitFor(() => assert.equal(faux.state.callCount, 2));
    await session.waitForIdle();
    assert.equal(sent.mock.callCount(), 2);
    assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details)["id"], id);
  },
);

nodeTest(
  "agent_start clears a completed compaction deferral so busy parents receive notices immediately",
  async (t) => {
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { session, pi, faux, sessionManager, finish, inspect } = await attached(t, () => {
      reached.resolve(undefined);
      return release.promise;
    });
    const sent = t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
      sessionManager.appendCustomMessageEntry(
        message.customType,
        message.content,
        true,
        message.details,
      );
    });
    faux.setResponses([fauxAssistantMessage("Busy reply.")]);
    let busy: Promise<void> | undefined;
    try {
      busy = session.prompt("Start a busy turn.");
      await reached.promise;
      assert.equal(session.isIdle, false);
      const first = finish("Completed first during compaction.").launch.id;
      const second = finish("Completed second during compaction.").launch.id;
      await session.extensionRunner.emit(beforeCompactEvent());
      await inspect(first);
      assert.equal(sent.mock.callCount(), 0);
      await session.extensionRunner.emit({ type: "agent_start" });
      await inspect(first);
      assert.equal(
        sent.mock.callCount(),
        0,
        "agent_start before session_compact must keep active compaction deferred",
      );
      await session.extensionRunner.emit(compactEvent(false));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await inspect(first);
      assert.equal(sent.mock.callCount(), 0, "busy flushRecheck still defers delivery");
      await session.extensionRunner.emit({ type: "agent_start" });
      await inspect(first);
      assert.equal(session.isIdle, false);
      assert.equal(sent.mock.callCount(), 2);
      const delivered = sent.mock.calls.map(({ arguments: [message] }) =>
        String(record(message.details)["id"]),
      );
      delivered.sort((left, right) => left.localeCompare(right));
      const expected = [first, second].sort((left, right) => left.localeCompare(right));
      assert.deepEqual(delivered, expected);
      for (const call of sent.mock.calls) {
        const options = call.arguments[1];
        assert.ok(options);
        assert.equal(options.triggerTurn, true, "busy delivery steers immediately");
        assert.equal(options.deliverAs, "steer");
      }
    } finally {
      release.resolve(undefined);
      await busy;
    }
    await session.waitForIdle();
  },
);

nodeTest(
  "staggered scans share a ledger through overflow retry until tree, idle compact or settled",
  async (t) => {
    const { session, pi, finish, inspect, sessionManager } = await attached(t);
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    const sent = t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
      sessionManager.appendCustomMessageEntry(
        message.customType,
        message.content,
        true,
        message.details,
      );
    });
    const emit = session.extensionRunner.emit.bind(session.extensionRunner);
    const events: Parameters<typeof emit>[0][] = [
      { type: "session_tree", newLeafId: null, oldLeafId: null },
      compactEvent(false),
      { type: "agent_settled", aborted: false },
    ];
    const publish = () => finish("x".repeat(24 * KiB)).launch.id;
    await inspect(publish());
    assert.equal(sent.mock.callCount(), 1);
    for (const [index, event] of events.entries()) {
      const id = publish();
      await inspect(id);
      assert.equal(sent.mock.callCount(), index + 1);
      if (index === 0) {
        await emit(compactEvent(true));
        await inspect(id);
        assert.equal(sent.mock.callCount(), 1, "retrying compaction kept the existing debit");
      }
      await emit(event);
      await t.waitFor(() => assert.equal(sent.mock.callCount(), index + 2));
      assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details)["id"], id);
    }
  },
);

nodeTest(
  "manual compaction delivers deferred completions after a later async session_compact handler finishes",
  async (t) => {
    const reachedCompact = Promise.withResolvers<undefined>();
    const releaseCompact = Promise.withResolvers<undefined>();
    const fixture = reports(t);
    const { agentDir, sessionManager, finish } = fixture;
    let deferredId = "";
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      settings: {
        compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
      },
      configure(pi) {
        agents(pi);
        pi.on("session_before_compact", () => {
          deferredId = finish("Completed during manual compaction.").launch.id;
        });
        pi.on("session_compact", async () => {
          reachedCompact.resolve(undefined);
          await releaseCompact.promise;
        });
      },
    });
    const { session, pi, faux } = native;
    t.after(async () => {
      releaseCompact.resolve(undefined);
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });
    faux.setResponses([
      fauxAssistantMessage("First reply with enough text to compact cleanly."),
      fauxAssistantMessage("Second reply with enough text to keep recent."),
      fauxAssistantMessage("Compaction summary."),
      fauxAssistantMessage("Received deferred completion."),
    ]);
    await session.prompt("Seed first turn of conversation history.");
    await session.prompt("Seed second turn of conversation history.");
    const sent = t.mock.method(pi, "sendMessage");
    const compacting = session.compact();
    try {
      await reachedCompact.promise;
      assert.equal(session.isIdle, false, "compaction stays busy while later handlers await");
      // Let the coordinator's initial setImmediate flush run while compaction is still busy.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      assert.equal(sent.mock.callCount(), 0, "deferred completion waits until compaction is idle");
    } finally {
      releaseCompact.resolve(undefined);
    }
    await compacting;
    await t.waitFor(() => {
      assert.ok(
        sent.mock.calls.some(
          ({ arguments: [message] }) => record(message.details)["id"] === deferredId,
        ),
      );
    });
    await session.waitForIdle();
  },
);

nodeTest(
  "a completion during automatic rollover reaches the ongoing tool loop before it yields",
  { timeout: 5_000 },
  async (t) => {
    const { agentDir, sessionManager, finish } = reports(t);
    const output = "Child finished while the parent was compacting.";
    const inspectCallId = "inspect-completed-child";
    let id = "";
    let ended = 0;
    const compactions: SessionCompactEvent[] = [];
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      // Turn the faux model's 128k context window into a 2k compaction threshold.
      settings: { compaction: { enabled: true, reserveTokens: 126_000, keepRecentTokens: 1 } },
      configure(pi) {
        agents(pi);
        pi.on("session_before_compact", ({ reason }) => {
          if (reason === "threshold") {
            id = finish(output).launch.id;
          }
        });
        pi.on("session_compact", (event) => {
          compactions.push(event);
        });
        pi.on("agent_end", () => {
          ended += 1;
        });
      },
    });
    const { session, faux } = native;
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });
    const receiptIds = () =>
      sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "agent-completion"
            ? [record(entry.details)["id"]]
            : [],
        );
    let continuedAfterRollover = false;
    let beforeYield:
      | { ended: number; inspected: boolean; receipts: unknown[]; seen: boolean }
      | undefined;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("The parent is continuing a tool loop."),
      () => {
        continuedAfterRollover = compactions.length === 1 && session.isStreaming && ended === 0;
        // Inspect is a real reconciliation path, so the result need not wait for a watch hint.
        return fauxAssistantMessage(
          fauxToolCall("agent_runs", { action: "inspect", id }, { id: inspectCallId }),
          { stopReason: "toolUse" },
        );
      },
      ({ messages }) => {
        beforeYield = {
          ended,
          inspected: messages.some(
            (message) =>
              message.role === "toolResult" &&
              message.toolCallId === inspectCallId &&
              !message.isError,
          ),
          receipts: receiptIds(),
          seen: messages.some(
            (message) =>
              message.role === "user" && JSON.stringify(message.content).includes(output),
          ),
        };
        return fauxAssistantMessage("Finished the original tool loop.");
      },
      fauxAssistantMessage("Finished the late wake-up."), // Baseline recovery after the parent yields.
    ]);

    await session.prompt("Continue the tool loop. ".repeat(400));
    await t.waitFor(() => assert.deepEqual(receiptIds(), [id]));
    await session.waitForIdle();
    assert.notEqual(id, "");
    assert.deepEqual(
      compactions.map(({ reason, willRetry }) => [reason, willRetry]),
      [["threshold", false]],
    );
    assert.equal(continuedAfterRollover, true, "the original tool loop continued after compaction");
    assert.deepEqual(receiptIds(), [id], "settlement did not duplicate the receipt");
    assert.deepEqual(
      beforeYield,
      { ended: 0, inspected: true, receipts: [id], seen: true },
      "the child report must reach the same running parent before agent_end",
    );
  },
);

const channel = "pi-posthorse:steering-budget";

nodeTest("ordinary delivery releases consumed bytes without Posthorse", async (t) => {
  const { session, faux, finish, inspect } = await attached(t);
  session.settingsManager.applyOverrides({
    compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
  });
  const first = "x".repeat(80 * KiB);
  const second = "y".repeat(40 * KiB);
  const inspectTool = () =>
    fauxAssistantMessage(
      fauxToolCall("agent_runs", { action: "inspect", id: "report-1", length: 8 }),
      { stopReason: "toolUse" },
    );
  const seen: boolean[][] = [];
  const capture = ({ messages }: TranscriptContext) => {
    const body = JSON.stringify(messages);
    seen.push([body.includes(first), body.includes(second)]);
  };
  faux.setResponses([
    async () => {
      await inspect(finish(first).launch.id);
      return inspectTool();
    },
    (ctx) => {
      capture(ctx);
      return inspectTool();
    },
    async (ctx) => {
      capture(ctx);
      await inspect(finish(second).launch.id);
      return inspectTool();
    },
    (ctx) => {
      capture(ctx);
      return fauxAssistantMessage("Done.");
    },
    fauxAssistantMessage("Late wake."),
  ]);
  await session.prompt("Read the reports.");
  await session.waitForIdle();
  assert.deepEqual(seen, [
    [true, false],
    [true, false],
    [true, true],
  ]);
});

nodeTest("an ordinary tool turn retries a deferred suffix only if it now fits", async (t) => {
  for (const size of [60, 92]) {
    await t.test(`${size} KiB suffix`, async (subtest) => {
      const { agentDir, sessionManager, finish } = reports(subtest);
      const native = await createNativeSessionFixture({
        cwd: process.cwd(),
        agentDir,
        sessionManager,
        settings: {
          compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
        },
        configure(pi) {
          agents(pi);
          pi.registerTool({
            name: "step",
            label: "step",
            description: "Continue without checking on children.",
            parameters: { type: "object", properties: {} },
            execute: async () => ({ content: [{ type: "text", text: "Next." }], details: {} }),
          });
        },
      });
      const { session, faux } = native;
      subtest.after(async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await native.dispose();
      });
      const first = "x".repeat(80 * KiB);
      const second = "y".repeat(size * KiB);
      const step = () => fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
      const requests: string[] = [];
      const capture = ({ messages }: TranscriptContext) => {
        requests.push(JSON.stringify(messages));
        return requests.length === 1 ? step() : fauxAssistantMessage("Done.");
      };
      faux.setResponses([
        async () => {
          finish(first);
          const { id } = finish(second).launch;
          const runs = session.agent.state.tools.find(({ name }) => name === "agent_runs");
          assert.ok(runs);
          await runs.execute(id, { action: "inspect", id, length: 8 });
          return step();
        },
        capture,
        capture,
        capture,
      ]);
      await session.prompt("Take two steps.");
      await subtest.waitFor(() => assert.equal(requests.length, size === 60 ? 2 : 3));
      await session.waitForIdle();
      assert.equal(requests[0]?.includes(first), true);
      assert.equal(requests[0].includes("Agent run report-2:"), false);
      assert.equal(requests[1]?.includes("Agent run report-2:"), size === 60);
      assert.equal(requests[1].includes(second), size === 60);
      assert.equal(requests.at(-1)?.includes("Agent run report-2:"), true);
    });
  }
});

nodeTest("shared-bus rollovers respect both extension orders", async (t) => {
  for (const mode of ["producer first", "subagents first", "native threshold"]) {
    await t.test(mode, async (subtest) => {
      const producerFirst = mode === "producer first";
      const { agentDir, sessionManager, finish } = reports(subtest);
      const sessionId = sessionManager.getSessionId();
      const eventBus = createEventBus();
      const first = "first\n".padEnd(40 * KiB, "1");
      const second = "second\n".padEnd(20 * KiB, "2");
      const third = "third\n".padEnd(20 * KiB, "3");
      const outputs = [first, second, third];
      const requests: { compactions: string[]; wholeReports: boolean[] }[] = [];
      const native = await createNativeSessionFixture({
        cwd: process.cwd(),
        agentDir,
        sessionManager,
        eventBus,
        settings: {
          steeringMode: "all",
          compaction: { enabled: true, reserveTokens: 80_000, keepRecentTokens: 1 },
        },
        configure(pi) {
          if (!producerFirst) {
            agents(pi);
          }
          pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
          let compacted = false;
          pi.on("session_before_compact", ({ preparation }) => {
            if (compacted) {
              pi.appendEntry("rollover-anchor", {});
              const firstKeptEntryId = sessionManager.getLeafId();
              assert.ok(firstKeptEntryId !== null);
              return {
                compaction: {
                  summary: "Native rollover.",
                  firstKeptEntryId,
                  tokensBefore: preparation.tokensBefore,
                },
              };
            }
            compacted = true;
            finish(first);
            return {
              compaction: {
                summary: "First rollover.",
                firstKeptEntryId: preparation.firstKeptEntryId,
                tokensBefore: preparation.tokensBefore,
              },
            };
          });
          pi.on("turn_end", (event, ctx) => {
            if (event.outcome !== "completed" || ctx.signal?.aborted === true) {
              return;
            }
            if (event.toolResults.some((result) => result.toolName === "grow")) {
              assert.ok((ctx.getContextUsage()?.tokens ?? 0) > 48_000);
              if (mode === "native threshold") {
                // With fresh owner input, Posthorse leaves rollover to the next native check.
                pi.events.emit(channel, { type: "turn_end", sessionId });
                return;
              }
              pi.events.emit(channel, { type: "turn_end", sessionId, remainingTokens: 32_000 });
              return {
                entries: [
                  ...event.entries,
                  { type: "compaction", firstKeptEntryId: null, summary: "Eager rollover." },
                ],
              };
            }
            pi.events.emit(channel, { type: "turn_end", sessionId });
            return;
          });
          if (producerFirst) {
            agents(pi);
          }
          for (const name of ["prime", "grow"]) {
            pi.registerTool({
              name,
              label: name,
              description: "Grow the native context to the compaction threshold.",
              parameters: { type: "object", properties: {} },
              execute: async () => {
                if (name === "grow") {
                  finish(second);
                  finish(third);
                } else if (mode === "native threshold") {
                  pi.sendMessage(
                    { customType: "owner-input", content: "Continue.", display: false },
                    { deliverAs: "steer" },
                  );
                }
                const content = [
                  {
                    type: "text" as const,
                    text: "x".repeat(name === "grow" ? 210_000 : 100_000),
                  },
                ];
                return { content, details: {} };
              },
            });
          }
        },
      });
      const { session, faux } = native;
      const other = await createNativeSessionFixture({
        cwd: process.cwd(),
        agentDir,
        eventBus,
        configure(pi) {
          pi.on("session_start", (_event, ctx) => {
            pi.events.emit(channel, {
              type: "ready",
              sessionId: ctx.sessionManager.getSessionId(),
            });
          });
        },
      });
      subtest.after(async () => {
        await other.dispose();
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await native.dispose();
      });
      const tool = (name: string) =>
        fauxAssistantMessage(fauxToolCall(name, {}), {
          stopReason: "toolUse",
        });
      const capture = ({ messages }: TranscriptContext) => {
        requests.push({
          compactions: sessionManager
            .getBranch()
            .flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : [])),
          wholeReports: outputs.map((output) =>
            messages.some((message) => {
              if (message.role !== "user") {
                return false;
              }
              return typeof message.content === "string"
                ? message.content.includes(output)
                : message.content.some(
                    (block) => block.type === "text" && block.text.includes(output),
                  );
            }),
          ),
        });
        return fauxAssistantMessage("Finished.");
      };
      faux.setResponses([tool("prime"), tool("grow"), capture, capture, capture]);
      await session.prompt("Continue the tool loop. ".repeat(4_500));
      const receipts = () =>
        sessionManager
          .getBranch()
          .flatMap((entry) =>
            entry.type === "custom_message" && entry.customType === "agent-completion"
              ? [entry]
              : [],
          );
      await subtest.waitFor(() => assert.equal(receipts().length, 3));
      await session.waitForIdle();
      if (mode === "native threshold") {
        assert.deepEqual(
          requests[0],
          {
            compactions: ["First rollover.", "Native rollover."],
            wholeReports: [false, false, false],
          },
          "the old window's progress floor must not truncate a report before native compaction",
        );
        assert.deepEqual(requests[1]?.wholeReports, [true, true, true]);
      } else {
        assert.deepEqual(
          requests[0],
          {
            compactions: ["First rollover.", "Eager rollover."],
            wholeReports: [true, true, false],
          },
          "only the two whole reports that fit",
        );
      }
      assert.deepEqual(
        receipts().map((entry) => record(entry.details)["id"]),
        ["report-1", "report-2", "report-3"],
      );
      assert.ok(
        receipts().every((entry) => record(record(entry.details)["page"])["truncated"] === false),
      );
    });
  }
});

nodeTest(
  "late ordinary scans use the latest native preview without borrowing a clone's readiness",
  async (t) => {
    for (const mode of ["clone", "publisher first", "publisher last", "withdrawn", "expanded"]) {
      await t.test(mode, async (subtest) => {
        const { agentDir, sessionManager, finish } = reports(subtest);
        const sessionId = sessionManager.getSessionId();
        const eventBus = createEventBus();
        const output = "result".padEnd(80 * KiB, "r");
        const large = "x".repeat(180_000);
        const short = "redacted";
        const fits = mode !== "withdrawn" && mode !== "expanded";
        const native = await createNativeSessionFixture({
          cwd: process.cwd(),
          agentDir,
          sessionManager,
          eventBus,
          settings: {
            compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
          },
          configure(pi) {
            const publisher = () => {
              pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
              pi.on("turn_end", (event) => {
                pi.events.emit(channel, {
                  type: "turn_end",
                  sessionId,
                  messageEntryId: event.messageEntryId,
                  ...(event.entries.length === 0
                    ? {}
                    : {
                        withPreview: (price: (view: TurnEndEvent) => void) => price(event),
                      }),
                });
              });
            };
            const edit = () =>
              pi.on("turn_end", (event) => {
                const [targetId] = event.toolResultEntryIds;
                if (targetId === undefined) {
                  return;
                }
                return {
                  entries: [
                    {
                      type: "context_edit",
                      targetId,
                      replacement: {
                        content: [{ type: "text", text: mode === "expanded" ? large : short }],
                      },
                    },
                  ],
                };
              });
            if (mode === "publisher first") {
              publisher();
            }
            if (mode === "withdrawn" || mode === "publisher first") {
              edit();
            }
            if (mode !== "publisher first") {
              agents(pi);
            }
            if (mode === "withdrawn") {
              pi.on("turn_end", () => ({ entries: [] }));
            } else if (mode === "publisher last" || mode === "expanded") {
              edit();
            }
            pi.on("turn_end", async (event) => {
              if (event.toolResults.length === 0) {
                return;
              }
              const { id } = finish(output).launch;
              const runs = native.session.agent.state.tools.find(
                ({ name }) => name === "agent_runs",
              );
              assert.ok(runs);
              await runs.execute(id, { action: "inspect", id, length: 8 });
            });
            if (mode === "publisher first") {
              agents(pi);
            } else if (mode !== "clone") {
              publisher();
            }
            pi.registerTool({
              name: "read_data",
              label: "read_data",
              description: "Read a tool result before projection.",
              parameters: { type: "object", properties: {} },
              execute: async () => ({
                content: [
                  { type: "text", text: mode === "expanded" || mode === "clone" ? short : large },
                ],
                details: {},
              }),
            });
          },
        });
        const { session, faux } = native;
        subtest.after(async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          await native.dispose();
        });
        if (mode === "clone") {
          const header = sessionManager.getHeader();
          assert.ok(header);
          const clone = SessionManager.inMemory(process.cwd(), undefined, [header]);
          const other = await createNativeSessionFixture({
            cwd: process.cwd(),
            agentDir,
            eventBus,
            sessionManager: clone,
            configure(pi) {
              pi.on("session_start", () =>
                pi.events.emit(channel, {
                  type: "ready",
                  sessionId: clone.getSessionId(),
                  owns: (manager: unknown) => manager === clone,
                }),
              );
            },
          });
          subtest.after(other.dispose);
        }
        const requests: string[] = [];
        const capture = ({ messages }: TranscriptContext) => {
          requests.push(JSON.stringify(messages));
          return fauxAssistantMessage("Done.");
        };
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("read_data", {}), { stopReason: "toolUse" }),
          capture,
          capture,
          capture,
        ]);
        await session.prompt("Read the data.");
        await session.waitForIdle();
        assert.equal(requests[0]?.includes(fits ? short : large), true);
        assert.equal(requests[0].includes("Agent run report-1:"), true);
        assert.equal(requests[0].includes(output), fits);
        assert.equal(requests.length, 1);
        assert.ok(sessionManager.getBranch().every((entry) => entry.type !== "compaction"));
      });
    }
  },
);

nodeTest(
  "only a matching committed compaction carries its estimate through the next request",
  async (t) => {
    for (const mode of ["marker", "replace before", "replace after"]) {
      await t.test(mode, async (subtest) => {
        const { agentDir, sessionManager, finish } = reports(subtest);
        const output = "q".repeat(80 * KiB);
        const native = await createNativeSessionFixture({
          cwd: process.cwd(),
          agentDir,
          sessionManager,
          settings: {
            compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
          },
          configure(pi) {
            pi.on("turn_end", (event) => {
              if (event.turnIndex !== 0) {
                return;
              }
              const summary = mode === "marker" ? "Small." : "s".repeat(150_000);
              pi.events.emit(channel, {
                type: "turn_end",
                sessionId: sessionManager.getSessionId(),
                messageEntryId: event.messageEntryId,
                boundary: "explicit",
                remainingTokens: mode === "marker" ? 60_000 : 22_000,
                matches: (candidate: string, id: string | null) =>
                  candidate === summary && id === null,
              });
              return { entries: [{ type: "compaction", summary, firstKeptEntryId: null }] };
            });
            if (mode !== "replace before") {
              agents(pi);
            }
            pi.on("turn_end", (event) => {
              if (event.turnIndex !== 0) {
                return;
              }
              if (mode === "marker") {
                return {
                  entries: [...event.entries, { type: "custom", customType: "marker", data: {} }],
                };
              }
              return {
                entries: [{ type: "compaction", summary: "Small.", firstKeptEntryId: null }],
              };
            });
            if (mode === "replace before") {
              agents(pi);
            }
          },
        });
        const { session, faux } = native;
        subtest.after(async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          await native.dispose();
        });
        const list = () =>
          fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
            stopReason: "toolUse",
          });
        let received = false;
        faux.setResponses([
          list(),
          async () => {
            const { id } = finish(output).launch;
            const runs = session.agent.state.tools.find(({ name }) => name === "agent_runs");
            assert.ok(runs);
            await runs.execute(id, { action: "inspect", id, length: 8 });
            return list();
          },
          ({ messages }) => {
            received = JSON.stringify(messages).includes(output);
            return fauxAssistantMessage("Done.");
          },
        ]);
        await session.prompt("Check the reports.");
        await session.waitForIdle();
        assert.ok(received);
        assert.deepEqual(
          sessionManager
            .getBranch()
            .flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : [])),
          ["Small."],
        );
      });
    }
  },
);

nodeTest("late scans share one draft budget across repeated rollovers", async (t) => {
  for (const producerFirst of [true, false]) {
    await t.test(producerFirst ? "producer first" : "subagents first", async (subtest) => {
      const { agentDir, sessionManager, finish } = reports(subtest);
      const sessionId = sessionManager.getSessionId();
      const outputs = ["a", "b", "c"].map((letter) => letter.repeat(40 * KiB));
      const pending = "p".repeat(28 * KiB);
      const unknown = "u".repeat(40 * KiB);
      const settled: boolean[] = [];
      let idle = false;
      const publish = async (output: string) => {
        const runs = native.session.agent.state.tools.find(({ name }) => name === "agent_runs");
        assert.ok(runs);
        const { id } = finish(output).launch;
        await runs.execute(id, { action: "inspect", id, length: 8 });
      };
      const requests: number[][] = [];
      let drafts = 0;
      const native = await createNativeSessionFixture({
        cwd: process.cwd(),
        agentDir,
        sessionManager,
        settings: {
          steeringMode: "all",
          compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
        },
        configure(pi) {
          if (!producerFirst) {
            agents(pi);
          }
          pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
          pi.on("turn_end", (event) => {
            if (event.toolResults.some((result) => result.toolName === "grow")) {
              drafts++;
              pi.events.emit(channel, {
                type: "turn_end",
                sessionId,
                boundary: drafts === 2 ? "explicit" : "threshold",
                ...(drafts === 2 ? {} : { remainingTokens: 43_000 }),
              });
              return {
                entries: [
                  ...event.entries,
                  { type: "compaction", firstKeptEntryId: null, summary: `Reset ${drafts}.` },
                ],
              };
            }
            pi.events.emit(channel, { type: "turn_end", sessionId });
            return;
          });
          if (producerFirst) {
            agents(pi);
          }
          pi.registerTool({
            name: "grow",
            label: "grow",
            description: "Fill the old window.",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              if (drafts === 2) {
                await publish(pending);
              }
              return { content: [{ type: "text", text: "x".repeat(270_000) }], details: {} };
            },
          });
          pi.on("turn_end", async (event, ctx) => {
            if (!event.entries.some((entry) => entry.type === "compaction")) {
              return;
            }
            assert.ok((ctx.getContextUsage()?.tokens ?? 0) > 64_000);
            if (drafts === 2) {
              await publish(unknown);
            } else if (drafts === 3) {
              // Each inspect reconciles real files before this handler releases Pi's draft.
              for (const output of outputs) {
                await publish(output);
              }
            }
          });
          pi.on("agent_settled", () => {
            idle = true;
          });
        },
      });
      const { session, faux } = native;
      subtest.after(async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await native.dispose();
      });
      const grow = () => fauxAssistantMessage(fauxToolCall("grow", {}), { stopReason: "toolUse" });
      const capture = ({ messages }: TranscriptContext) => {
        const content = JSON.stringify(messages.filter((message) => message.role === "user"));
        requests.push(
          [...outputs, pending, unknown].flatMap((output, i) =>
            content.includes(output) ? [i] : [],
          ),
        );
        settled.push(idle);
        return fauxAssistantMessage("Received.");
      };
      faux.setResponses([
        grow(),
        grow(),
        (ctx) => {
          capture(ctx);
          return grow();
        },
        (ctx) => {
          capture(ctx);
          return fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
            stopReason: "toolUse",
          });
        },
        (ctx) => {
          capture(ctx);
          return fauxAssistantMessage(
            fauxToolCall("agent_runs", { action: "inspect", id: "report-1", length: 8 }),
            { stopReason: "toolUse" },
          );
        },
        capture,
        capture,
        capture,
      ]);
      await session.prompt("Continue.");
      await session.waitForIdle();
      assert.equal(drafts, 3);
      assert.deepEqual(requests[0], [4], "unpriced reset cannot spend outgoing usage");
      assert.deepEqual(
        requests[1],
        [0, 1, 3],
        "already priced pending input must not be charged twice",
      );
      assert.deepEqual(requests[3], [0, 1, 2, 3], "prior consumption frees an ordinary wave");
      assert.equal(settled[3], false);
      const receipts = sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "agent-completion"
            ? [record(entry.details)]
            : [],
        );
      assert.deepEqual(
        receipts.map((details) => details["id"]),
        ["report-1", "report-2", "report-3", "report-4", "report-5"],
      );
      assert.ok(receipts.every((details) => record(details["page"])["truncated"] === false));
    });
  }
});

nodeTest("overflow retries defer and cancelled compaction preserves the wave debit", async (t) => {
  const { base, owner, agentDir, finish, sessionManager } = reports(t);
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
  });
  const { pi, context } = native;
  const reporter = new BackgroundReporter(() => context);
  const coordinator = new CompletionCoordinator(pi, reporter, () =>
    Promise.reject(new Error("unused")),
  );
  t.after(async () => {
    coordinator.close();
    await native.dispose();
  });
  const binding = { context, base, owner, agentDir, host: undefined };
  t.mock.method(pi, "getSettings");
  const usage = t.mock.method(context, "getContextUsage", () => ({
    contextWindow: 100_000,
    tokens: 100_000,
    percent: 100,
  }));
  const sent: unknown[] = [];
  t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
    sent.push(record(message.details)["id"]);
    sessionManager.appendCustomMessageEntry(
      message.customType,
      message.content,
      true,
      message.details,
    );
  });
  const first = finish("first").launch.id;
  coordinator.start(binding);
  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, [], "active compaction defers delivery");
  coordinator.endDeferredPhase(compactEvent(true), context);
  coordinator.scan();
  assert.deepEqual(sent, [], "overflow retry keeps delivery deferred");
  coordinator.settled();
  assert.deepEqual(sent, [first]);

  const second = finish("second").launch.id;
  const busy = t.mock.method(context, "isIdle", () => false);
  coordinator.beginDeferredPhase();
  const cancelled: SessionCompactFailedEvent = {
    type: "session_compact_failed",
    reason: "threshold",
    aborted: true,
    willRetry: false,
    fromExtension: false,
  };
  coordinator.endDeferredPhase(cancelled, context);
  const readsBeforeTurnEnd = usage.mock.callCount();
  coordinator.endCompactionIfComplete("turn_end");
  assert.equal(usage.mock.callCount(), readsBeforeTurnEnd + 1, "turn_end rechecks the wave budget");
  assert.deepEqual(sent, [first], "continued work cannot spend the progress floor twice");
  busy.mock.restore();

  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, [first]);
  coordinator.endDeferredPhase(compactEvent(false), context);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(sent, [first, second]);

  const third = finish("third").launch.id;
  coordinator.beginDeferredPhase();
  coordinator.scan();
  coordinator.endDeferredPhase(compactEvent(false), context);
  coordinator.beginDeferredPhase();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(sent, [first, second]);
  coordinator.settled();
  assert.deepEqual(sent, [first, second, third]);
});

nodeTest("tree deferral recovers after abort or cancelled navigation", async (t) => {
  const { base, owner, agentDir, finish, sessionManager } = reports(t);
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
  });
  const { pi, context } = native;
  const reporter = new BackgroundReporter(() => context);
  const coordinator = new CompletionCoordinator(pi, reporter, () =>
    Promise.reject(new Error("unused")),
  );
  t.after(async () => {
    coordinator.close();
    await native.dispose();
  });
  const binding = { context, base, owner, agentDir, host: undefined };
  t.mock.method(pi, "getSettings");
  t.mock.method(context, "getContextUsage", () => ({
    contextWindow: 100_000,
    tokens: 0,
    percent: 0,
  }));
  const idle = t.mock.method(context, "isIdle", () => false);
  const sent: unknown[] = [];
  t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
    sent.push(record(message.details)["id"]);
    sessionManager.appendCustomMessageEntry(
      message.customType,
      message.content,
      true,
      message.details,
    );
  });
  coordinator.start(binding);
  const controller = new AbortController();
  coordinator.beginDeferredPhase("tree", controller.signal);
  const first = finish("first").launch.id;
  coordinator.scan();
  assert.deepEqual(sent, []);
  controller.abort();
  await t.waitFor(() => assert.deepEqual(sent, [first]));

  const second = finish("second").launch.id;
  coordinator.beginDeferredPhase("tree");
  coordinator.scan();
  assert.deepEqual(sent, [first]);
  idle.mock.mockImplementation(() => true);
  await t.waitFor(() => assert.deepEqual(sent, [first, second]));
});

nodeTest(
  "failed dispatch is retriable without a debit and closing clears the previous attachment ledger",
  async (t) => {
    const { base, owner, agentDir, finish, sessionManager } = reports(t);
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
    });
    const { pi, context } = native;
    const reporter = new BackgroundReporter(() => context);
    const failure = t.mock.method(reporter, "report", () => undefined);
    const coordinator = new CompletionCoordinator(pi, reporter, () =>
      Promise.reject(new Error("unused")),
    );
    t.after(async () => {
      coordinator.close();
      await native.dispose();
    });
    const binding = { context, base, owner, agentDir, host: undefined };
    const settings = t.mock.method(pi, "getSettings");
    const usage = t.mock.method(context, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    let reject = true;
    const sent: unknown[] = [];
    t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
      if (reject) {
        reject = false;
        throw new Error("dispatch failed");
      }
      sent.push(record(message.details)["id"]);
      sessionManager.appendCustomMessageEntry(
        message.customType,
        message.content,
        true,
        message.details,
      );
    });
    coordinator.start(binding);
    coordinator.scan();
    assert.equal(usage.mock.callCount(), 0, "an empty scan must not project the session journal");
    assert.equal(settings.mock.callCount(), 0, "an empty scan must not read settings");
    finish("a".repeat(24 * KiB));
    coordinator.scan();
    assert.equal(failure.mock.callCount(), 1);
    coordinator.scan();
    assert.deepEqual(sent, ["report-1"]);
    finish("b".repeat(24 * KiB));
    coordinator.scan();
    assert.deepEqual(sent, ["report-1"]);
    coordinator.close();
    coordinator.start(binding);
    coordinator.scan();
    assert.deepEqual(sent, ["report-1", "report-2"]);
  },
);

nodeTest(
  "completion receipts without an entry id still suppress redelivery and quit releases holds",
  async (t) => {
    const { base, owner, agentDir, finish, sessionManager } = reports(t);
    const { launch } = finish("done");
    hold(owner, launch.id);
    const source = {
      where: "file" as const,
      completions: () => new Map<string, string | undefined>([[launch.id, undefined]]),
    };
    const reconciled = notifications(source, base, owner);
    assert.deepEqual(reconciled.notices, []);
    assert.equal(completionDelivery(owner, launch.id, undefined).kind, "deliverable");
    const journal = path.join(base, "parent.jsonl");
    const receipt = {
      type: "custom_message",
      customType: "agent-completion",
      details: { owner, id: launch.id, completed: true },
    };
    fs.writeFileSync(
      journal,
      `${JSON.stringify(sessionManager.getHeader())}\n${JSON.stringify(receipt)}\n`,
    );
    const file = t.mock.method(sessionManager, "getSessionFile", () => journal);
    const pending = await subagentBackgroundWork({
      base,
      owner,
      sessionManager,
      survivesRestart: false,
      stop: () => assert.fail("Background work must not stop the child."),
    });
    file.mock.restore();
    assert.deepEqual(pending, []);

    // Failed async sendMessage during quit must not leak permanent holds for the owner.
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      configure(pi) {
        agents(pi);
      },
    });
    t.after(() => native.dispose());
    hold(owner, "leaked-on-quit");
    assert.equal(completionDelivery(owner, "leaked-on-quit", undefined).kind, "held");
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    assert.equal(completionDelivery(owner, "leaked-on-quit", undefined).kind, "deliverable");
  },
);

nodeTest("a superseded runtime cannot release its replacement's completion holds", async (t) => {
  const { owner, sessionManager, agentDir } = reports(t);
  const attach = async () => {
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      configure: agents,
    });
    t.after(() => native.dispose());
    return native;
  };
  const old = await attach();
  const replaced = await attach();
  const current = await attach();
  const id = "in-flight";
  hold(owner, id);
  old.faux.setResponses([fauxAssistantMessage("Done")]);
  await old.session.prompt("Finish the turn.");
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await old.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await replaced.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await current.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "deliverable");
});
