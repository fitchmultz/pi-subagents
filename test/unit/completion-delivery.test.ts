import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import {
  allocateCompletionBudgets,
  computeWaveBudget,
  formatCompletionOutput,
} from "../../src/agent/completion-budget.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { LATE_OVERSEER_NOTE_WINDOW_MS } from "../../src/agent/notification-scan-cache.ts";
import { subagentBackgroundWork } from "../../src/agent/background-work.ts";
import agents from "../../src/agent/index.ts";
import {
  completionDelivery,
  hold,
  notifications,
  settle,
  type Completion,
} from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  enqueue,
  ownerDirectory,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { runsSchema } from "../../src/agent/tool-schemas.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { readMessageText } from "../../src/shared/message-text.ts";
import { readOutputPage } from "../../src/shared/output-page.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { array, numberValue, record, text } from "../support/assertions.ts";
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
      waveBudget: availableBytes === undefined ? undefined : { availableBytes, unconsumedBytes },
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
  assert.deepEqual(allocateCompletionBudgets(sizes, { availableBytes, unconsumedBytes: 0 }), [
    32 * KiB,
  ]);
  assert.deepEqual(allocateCompletionBudgets(sizes, { availableBytes, unconsumedBytes: 1 }), []);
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
      const page = record(record(details).page);
      assert.equal(record(details).reportVersion, 1);
      assert.equal(record(details).outputFile, file);
      assert.equal(readMessageText(content, page), output);
      assert.equal(page.truncated, false);
      assert.equal(page.nextOffset, size * KiB);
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
        const page = record(record(message.details).page);
        assert.equal(page.truncated, false);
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
    assert.equal(record(record(notice.message.details).page).truncated, false);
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
    assert.equal(details.outputFile, file);
    const page = record(details.page);
    const { nextOffset: headEnd, tailOffset: tailStart } = page;
    assert.ok(typeof headEnd === "number" && typeof tailStart === "number");
    assert.equal(page.truncated, true);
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
      const body = record(record(reply.details).output);
      const chunk = text(body.text);
      assert.ok(chunk.length > 0);
      const end = offset + Buffer.byteLength(chunk);
      assert.ok(end <= tailStart);
      assert.equal(body.size, raw.length);
      const header = `Agent run ${launch.id} (Child 1) · bytes ${offset}-${end - 1} of ${raw.length} · ${file}`;
      const content = text(reply.content[0]?.text);
      assert.ok(content.startsWith(`${header}\n${chunk}`));
      if (end < tailStart) {
        assert.equal(body.nextOffset, end);
        assert.ok(
          content.endsWith(
            `continue with agent_runs inspect id=${launch.id} offset=${end} endOffset=${tailStart}]`,
          ),
        );
      } else {
        assert.equal(body.nextOffset, undefined);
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
  assert.equal(record(runsSchema.properties.endOffset).minimum, 1);
  assert.equal(record(runsSchema.properties.length).maximum, 51200);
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
      sends.mock.calls.map(({ arguments: [message] }) => record(message.details).id),
      ids,
    );
    assert.deepEqual(
      sends.mock.calls.map(({ arguments: [, options] }) => options?.triggerTurn),
      [false, false, true, false, false, true],
    );
    for (const {
      arguments: [message],
    } of sends.mock.calls) {
      assert.equal(record(record(message.details).page).truncated, false);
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
    assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details).id, id);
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
        String(record(message.details).id),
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
      assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details).id, id);
    }
  },
);

nodeTest(
  "malformed notes and escalation files stay isolated while healthy notices deliver",
  (t) => {
    const { base, owner, sessionManager, finish } = reports(t);
    const healthy = finish("Healthy output");
    const incomplete = (id: string) => {
      const dir = runDirectory(base, id);
      write(path.join(dir, "launch.json"), {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        prompt: id,
        overseer: { enabled: true, judge: "auto" },
      });
      return dir;
    };
    const notesDir = incomplete("bad-notes");
    fs.writeFileSync(path.join(notesDir, "overseer-notes.json"), "{");
    const escalationDir = incomplete("bad-escalation");
    fs.writeFileSync(path.join(escalationDir, "escalation.json"), "{");
    const resolutionDir = incomplete("bad-resolution");
    write(path.join(resolutionDir, "escalation.json"), {
      id: "esc-bad-resolution",
      runId: "bad-resolution",
      owner,
      at: Date.now(),
      pauseNumber: 1,
      kind: "skeptic",
      summary: "Paused for review.",
      changedFiles: [],
      diffExcerpt: "",
      diffDigest: "digest",
      since: "launch",
    });
    fs.writeFileSync(path.join(resolutionDir, "escalation-resolution.json"), "{");
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    const result = watches.scan({ sessionManager }, base, owner);
    assert.equal(result.outcome.kind, "complete");
    assert.ok(result.notices.some((notice) => notice.id === healthy.launch.id));
    for (const id of ["bad-notes", "bad-escalation", "bad-resolution"]) {
      assert.ok(
        result.warnings.some((warning) => new RegExp(`Run ${id} `).test(warning)),
        `missing warning for ${id}`,
      );
    }
    const damagedFiles = [
      path.join(notesDir, "overseer-notes.json"),
      path.join(escalationDir, "escalation.json"),
      path.join(resolutionDir, "escalation-resolution.json"),
    ];
    for (const file of damagedFiles) {
      assert.equal(result.watchPaths.has(file), true, `${file} must stay watched`);
    }
    const repeated = watches.scan({ sessionManager }, base, owner);
    assert.equal(repeated.outcome.kind, "complete");
    assert.deepEqual(repeated.warnings, []);
    for (const file of damagedFiles) {
      assert.equal(repeated.watchPaths.has(file), true, `${file} must stay watched`);
    }
    const retained = watches.scan(
      {
        where: "file",
        completions: () => new Map([[healthy.launch.id, "receipt-healthy"]]),
        escalations: () => new Set(["kept-escalation"]),
        notes: () => new Set(["kept-note"]),
      },
      base,
      owner,
    );
    assert.equal(retained.outcome.kind, "complete");
    assert.equal(retained.outcome.liveNotes.has("kept-note"), true);
    assert.equal(retained.outcome.liveEscalations.has("kept-escalation"), true);
    // Closing the watches deterministically releases damaged-file state so a fresh attachment re-checks.
    watches.close();
    const reopened = watches.scan({ sessionManager }, base, owner);
    assert.equal(reopened.outcome.kind, "complete");
    assert.equal(reopened.warnings.length, 3);
  },
);

nodeTest(
  "aged runs with uncached noteIds read overseer-notes.json without freezing receipt pruning",
  (t) => {
    const { base, owner } = reports(t);
    const agedId = "aged-uncached-notes";
    const dir = runDirectory(base, agedId);
    const agedEndedAt = Date.now() - LATE_OVERSEER_NOTE_WINDOW_MS - 60_000;
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id: agedId,
      rootId: agedId,
      owner,
      prompt: "aged",
    });
    write(path.join(dir, "result.json"), {
      id: agedId,
      owner,
      status: "completed",
      endedAt: agedEndedAt,
    });
    const notesFile = path.join(dir, "overseer-notes.json");
    write(notesFile, {
      version: 1,
      notes: [
        {
          id: "note-aged-live",
          runId: agedId,
          owner,
          at: agedEndedAt,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/aged.ts",
              excerpt: "const aged = 1;",
              why: "Still live on disk.",
              blocking: false,
            },
          ],
        },
      ],
    });
    const receipts = {
      where: "file" as const,
      completions: () => new Map([[agedId, "receipt-aged"]]),
      escalations: () => new Set<string>(),
      notes: () => new Set(["note-aged-live", "note-stale-deleted"]),
    };
    // A cold incremental scan (e.g. after restart or cache eviction) populates settled without noteIds;
    // collectCompletedNotes must read overseer-notes.json instead of freezing receipt pruning.
    const incremental = notifications(receipts, base, owner, { dirtyRunIds: new Set() });
    assert.equal(incremental.outcome.kind, "complete");
    assert.equal(incremental.outcome.liveNotes.has("note-aged-live"), true);
    assert.equal(
      incremental.outcome.liveNotes.has("note-stale-deleted"),
      false,
      "missing noteIds must read overseer-notes.json instead of freezing receipt pruning",
    );

    // A follow-up incremental scan reuses the cached noteIds while still pruning stale receipts.
    const cachedScan = notifications(receipts, base, owner, { dirtyRunIds: new Set() });
    assert.equal(cachedScan.outcome.kind, "complete");
    assert.equal(cachedScan.outcome.liveNotes.has("note-aged-live"), true);
    assert.equal(cachedScan.outcome.liveNotes.has("note-stale-deleted"), false);

    // Deleting overseer-notes.json on the aged run updates hasNotes to false and clears noteIds.
    fs.rmSync(notesFile);
    const pruned = notifications(receipts, base, owner, { dirtyRunIds: new Set() });
    assert.equal(pruned.outcome.kind, "complete");
    assert.equal(pruned.outcome.liveNotes.has("note-aged-live"), false);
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
          ({ arguments: [message] }) => record(message.details).id === deferredId,
        ),
      );
    });
    await session.waitForIdle();
  },
);

nodeTest("overflow retry deferral clears on settlement or terminal end", async (t) => {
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
    tokens: 100_000,
    percent: 100,
  }));
  const sent: unknown[] = [];
  t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
    sent.push(record(message.details).id);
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
  coordinator.endDeferredPhase(false, context);
  coordinator.scan();
  assert.deepEqual(sent, [], "overflow retry keeps delivery deferred");
  coordinator.settled();
  assert.deepEqual(sent, [first]);

  const second = finish("second").launch.id;
  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, [first]);
  coordinator.endDeferredPhase(true, context);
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
  coordinator.endDeferredPhase(true, context);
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

nodeTest("expiry notes stay eligible when delivery is deferred", async (t) => {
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
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(pi, "getSettings");
  t.mock.method(context, "getContextUsage", () => ({
    contextWindow: 100_000,
    tokens: 0,
    percent: 0,
  }));
  const sent: string[] = [];
  t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
    const details = record(message.details);
    sent.push(typeof details.noteId === "string" ? `note:${details.noteId}` : String(details.id));
    sessionManager.appendCustomMessageEntry(
      message.customType,
      message.content,
      true,
      message.details,
    );
  });
  const { launch } = finish("output");
  const dir = runDirectory(base, launch.id);
  write(path.join(dir, "result.json"), {
    owner,
    id: launch.id,
    status: "completed",
    endedAt: now,
  });
  hold(owner, launch.id);
  coordinator.start(binding);
  coordinator.scan();
  assert.deepEqual(sent, []);
  now += LATE_OVERSEER_NOTE_WINDOW_MS - 1;
  write(path.join(dir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-deferred",
        runId: launch.id,
        owner,
        at: now,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/deferred.ts",
            excerpt: "const deferred = 1;",
            why: "Published just before the late-note cutoff.",
            blocking: false,
          },
        ],
      },
    ],
  });
  now += 2;
  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, []);
  coordinator.endDeferredPhase(true, context);
  await t.waitFor(() => assert.deepEqual(sent, ["note:note-deferred"]));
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
    sent.push(record(message.details).id);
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
      sent.push(record(message.details).id);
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
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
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

nodeTest(
  "subagentBackgroundWork marks paused running children with escalationId until resolved",
  async (t) => {
    const { base, owner, sessionManager } = reports(t);
    const makeRunning = (id: string, name: string) => {
      const dir = runDirectory(base, id);
      const launch = {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        name,
      };
      write(path.join(dir, "launch.json"), launch);
      write(path.join(dir, "admission.json"), { owner, id, at: Date.now() });
      write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: id });
      return dir;
    };

    makeRunning("active-child", "Active");
    const pausedDir = makeRunning("paused-child", "Paused");
    const escalationId = "esc-bg-1";
    write(path.join(pausedDir, "escalation.json"), {
      id: escalationId,
      runId: "paused-child",
      owner,
      at: Date.now(),
      pauseNumber: 1,
      kind: "skeptic",
      summary: "Needs parent review.",
      changedFiles: [],
      diffExcerpt: "",
      diffDigest: "digest-1",
      since: "launch",
    });

    const listWork = () =>
      subagentBackgroundWork({
        base,
        owner,
        sessionManager,
        survivesRestart: true,
        stop: () => assert.fail("Background work listing must not stop children."),
      });

    const initial = await listWork();
    const byId = new Map(initial.map((item) => [item.id, item]));
    assert.deepEqual([...byId.keys()].sort(), ["active-child", "paused-child"]);

    const activeItem = byId.get("active-child");
    assert.ok(activeItem !== undefined);
    assert.equal("paused" in activeItem, false);
    assert.equal("escalationId" in activeItem, false);

    const pausedItem = byId.get("paused-child");
    assert.ok(pausedItem !== undefined);
    assert.equal(pausedItem.paused, true);
    assert.equal(pausedItem.escalationId, escalationId);

    write(path.join(pausedDir, "escalation-resolution.json"), {
      escalationId,
      verdict: "approved",
      at: Date.now(),
    });

    const afterResolution = await listWork();
    const resolvedItem = afterResolution.find((item) => item.id === "paused-child");
    assert.ok(resolvedItem !== undefined);
    assert.equal("paused" in resolvedItem, false);
    assert.equal("escalationId" in resolvedItem, false);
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

nodeTest(
  "queued continuation waits for native settlement and runs once after a native wake",
  async (t) => {
    const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
    const sdk = fs.realpathSync(packageRoot());
    const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-settlement-"));
    const agentDir = path.join(workDir, "agent-dir");
    const cwd = path.join(workDir, "cwd");
    const controlDir = path.join(workDir, "control");
    fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(controlDir, { recursive: true });
    const requestsFile = path.join(workDir, "requests.log");
    const settlingFile = path.join(controlDir, "settling");
    const deferredWakeFile = path.join(controlDir, "deferred-wake");
    const inputFile = path.join(controlDir, "input");
    const wakeFile = path.join(controlDir, "wake");
    const owner = "owner-settlement";
    const base = ownerDirectory(agentDir, owner);
    const firstId = "run-first";
    const firstDir = runDirectory(base, firstId);
    const sessionFile = path.join(firstDir, "child.jsonl");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.writeFileSync(sessionFile, "");
    write(path.join(base, "attachment.json"), {
      ...ownIdentity(),
      generation: "gen-settlement",
      attached: true,
    });
    const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
    fs.writeFileSync(
      fixtureFile,
      `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const control = ${JSON.stringify(controlDir)};
const requests = ${JSON.stringify(requestsFile)};
const settling = ${JSON.stringify(settlingFile)};
const deferredWake = ${JSON.stringify(deferredWakeFile)};
const input = ${JSON.stringify(inputFile)};
const wake = ${JSON.stringify(wakeFile)};
export default function (pi) {
  const outputs = ["FIRST_OK", "WAKE_OK", "DEFERRED_WAKE_OK", "DEFERRED_USER_OK", "SECOND_OK"];
  let calls = 0, wakeQueued = false, queued = false, deferredStarted = false, inputBlocked = false;
  const waitForControl = (name) => new Promise((resolve) => {
    const watcher = fs.watch(control, (_event, file) => {
      if (String(file) !== name) return;
      watcher.close();
      resolve();
    });
  });
  const provider = fauxProvider({ provider: "settlement-test", models: [{ id: "m1", reasoning: false }] });
  provider.setResponses(Array.from({ length: 5 }, () => () => {
    const call = ++calls;
    const output = outputs[call - 1] ?? "UNEXPECTED";
    fs.appendFileSync(requests, call + ":" + output + "\\n");
    return fauxAssistantMessage(output);
  }));
  pi.registerProvider(provider.provider);
  pi.on("session_start", () => {
    const watcher = fs.watch(control, (_event, name) => {
      if (String(name) !== "wake" || !fs.existsSync(wake)) return;
      fs.rmSync(wake, { force: true });
      wakeQueued = true;
      pi.sendMessage({ customType: "wake", content: "Independent wake", display: false }, { triggerTurn: true });
    });
    pi.on("session_shutdown", () => watcher.close());
  });
  pi.on("before_agent_start", async (event) => {
    if (deferredStarted || event.messageType !== "custom" || event.message.customType !== "deferred-wake") return;
    deferredStarted = true;
    const released = waitForControl("release-wake");
    fs.writeFileSync(deferredWake, "");
    await released;
  });
  pi.on("input", async (event) => {
    if (event.text !== "Deferred user" || inputBlocked) return;
    inputBlocked = true;
    const released = waitForControl("release");
    fs.writeFileSync(input, "");
    await released;
  });
  pi.on("agent_settled", async () => {
    if (!wakeQueued || queued) return;
    queued = true;
    const released = waitForControl("release-settling");
    fs.writeFileSync(settling, "");
    await released;
    pi.sendMessage({ customType: "deferred-wake", content: "Deferred wake", display: false }, { triggerTurn: true });
    pi.sendUserMessage("Deferred user");
  });
}
`,
    );
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [fixtureFile],
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    const launch = {
      ...usageLaunch(sessionFile),
      id: firstId,
      rootId: firstId,
      owner,
      cwd,
      agentDir,
      sdk,
      entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      trusted: true,
      provider: "settlement-test",
      model: "m1",
      prompt: "First delegated run",
    };
    write(path.join(firstDir, "launch.json"), launch);
    enqueue(base, launch, { action: "run" });
    const runtimeDir = fs.mkdtempSync(
      path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
    );
    const child = spawn(process.execPath, [runnerPath, base, firstId, "tok-settlement", firstId], {
      cwd,
      env: { ...childEnvironment(launch), PI_INTERCOM_RUNTIME_DIR: runtimeDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit").catch(() => undefined);
      }
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.rmSync(`${runtimeDir}-agents`, { recursive: true, force: true });
    });
    const waitForFile = (file: string, label: string) =>
      t.waitFor(
        () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
        { timeout: 15_000 },
      );
    const resultOf = (id: string) =>
      record(JSON.parse(fs.readFileSync(path.join(base, id, "result.json"), "utf8")));
    const outputOf = (id: string) => fs.readFileSync(path.join(base, id, "output.txt"), "utf8");

    await waitForFile(path.join(firstDir, "result.json"), "first result.json");
    assert.equal(resultOf(firstId).status, "completed", `first run failed: ${stderr}`);
    assert.equal(outputOf(firstId), "FIRST_OK");
    fs.writeFileSync(wakeFile, "");
    await waitForFile(settlingFile, "wake settlement barrier");
    const secondLaunch = successor(base, launch, "Second delegated run", { cwd });
    assert.ok(secondLaunch);
    const secondId = secondLaunch.id;
    const secondDir = runDirectory(base, secondId);
    enqueue(base, secondLaunch, { action: "run" });
    // A stale steer admission proves the actor read the command directory while settlement is held.
    write(path.join(base, firstId, "commands", "sync-steer.json"), {
      id: "sync-steer",
      runId: firstId,
      action: "steer",
      prompt: "sync",
      createdAt: Date.now() + 60_000,
    });
    await waitForFile(
      path.join(base, firstId, "admissions", "sync-steer.json"),
      "settlement command processing barrier",
    );
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted while native settlement is blocked",
    );
    fs.writeFileSync(path.join(controlDir, "release-settling"), "");
    await waitForFile(deferredWakeFile, "deferred custom wake preflight");
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted while deferred wake preflight is blocked",
    );
    fs.writeFileSync(path.join(controlDir, "release-wake"), "");
    await waitForFile(inputFile, "deferred sendUserMessage input hook");
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted between deferred settlement actions",
    );
    fs.writeFileSync(path.join(controlDir, "release"), "");
    await waitForFile(path.join(secondDir, "result.json"), "second result.json");
    assert.equal(resultOf(secondId).status, "completed", `second run failed: ${stderr}`);
    assert.equal(outputOf(secondId), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(requestsFile, "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:WAKE_OK", "3:DEFERRED_WAKE_OK", "4:DEFERRED_USER_OK", "5:SECOND_OK"],
      "the wake, deferred actions, and queued continuation each produce one provider request",
    );
    assert.match(
      fs.readFileSync(sessionFile, "utf8"),
      /Deferred user/,
      "the deferred user message must reach the child journal",
    );
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  },
);

nodeTest("stop during deferred input preflight exits stopped without escalation", async (t) => {
  const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
  const sdk = fs.realpathSync(packageRoot());
  const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-stop-preflight-"));
  const agentDir = path.join(workDir, "agent-dir");
  const cwd = path.join(workDir, "cwd");
  const controlDir = path.join(workDir, "control");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  const inputFile = path.join(controlDir, "input");
  const holdGitFile = path.join(controlDir, "hold-git");
  const releaseGitFile = path.join(controlDir, "release-git");
  const gitDoneLog = path.join(workDir, "git-done.log");
  const fakeBin = path.join(workDir, "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(
    path.join(fakeBin, "git"),
    [
      "#!/bin/sh",
      `while [ -e ${JSON.stringify(holdGitFile)} ] && [ ! -e ${JSON.stringify(releaseGitFile)} ]; do sleep 0.01; done`,
      `${JSON.stringify(realGit)} "$@"`,
      "status=$?",
      `printf '%s\\n' "$*" >> ${JSON.stringify(gitDoneLog)}`,
      "exit $status",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const unexpectedFile = path.join(controlDir, "unexpected-submit");
  const afterInputFile = path.join(controlDir, "after-input");
  const settledFile = path.join(controlDir, "settled");
  const extraCallFile = path.join(controlDir, "extra-model-call");
  const owner = "owner-stop-preflight";
  const base = ownerDirectory(agentDir, owner);
  const firstId = "run-stop-first";
  const firstDir = runDirectory(base, firstId);
  const admissionsDir = path.join(base, firstId, "admissions");
  const sessionFile = path.join(firstDir, "child.jsonl");
  fs.mkdirSync(firstDir, { recursive: true });
  fs.mkdirSync(admissionsDir, { recursive: true });
  fs.writeFileSync(sessionFile, "");
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: "gen-stop-preflight",
    attached: true,
  });
  const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
  fs.writeFileSync(
    fixtureFile,
    `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const input = ${JSON.stringify(inputFile)};
const unexpected = ${JSON.stringify(unexpectedFile)};
const afterInput = ${JSON.stringify(afterInputFile)};
const settled = ${JSON.stringify(settledFile)};
const extraCall = ${JSON.stringify(extraCallFile)};
const admissions = ${JSON.stringify(admissionsDir)};
const firstAdmission = ${JSON.stringify(`${firstId}.json`)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-input-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return fauxAssistantMessage(calls === 1 ? "FIRST_OK" : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let nativeStarted = false;
  let releaseInput;
  const gate = new Promise((resolve) => { releaseInput = resolve; });
  let reachedAfterInput;
  const afterInputReached = new Promise((resolve) => { reachedAfterInput = resolve; });
  let reachedSettled;
  const settledReached = new Promise((resolve) => { reachedSettled = resolve; });
  let wakeBlocked = false;
  pi.on("session_start", () => {
    const watcher = fs.watch(admissions, (_event, name) => {
      const file = String(name);
      if (nativeStarted || !file.endsWith(".json") || file === firstAdmission) return;
      nativeStarted = true;
      pi.sendUserMessage("Blocked native wake");
    });
    pi.on("session_shutdown", async () => {
      watcher.close();
      if (!wakeBlocked) return;
      releaseInput();
      // Official Pi reaches the model prompt guard and settles the refused wake; Fitch Pi
      // closes turn admission before session_shutdown, so the resumed input is the deepest path.
      await (process.env.PI_COMPAT_HOST === "fork" ? afterInputReached : settledReached);
    });
  });
  pi.on("input", async (event) => {
    if (event.text === "Blocked continuation") {
      fs.writeFileSync(unexpected, "");
      await new Promise(() => {});
      return;
    }
    if (event.text !== "Blocked native wake" || wakeBlocked) return;
    wakeBlocked = true;
    fs.writeFileSync(input, "");
    await gate;
  });
  pi.on("input", (event) => {
    if (!wakeBlocked || event.text !== "Blocked native wake") return;
    fs.writeFileSync(afterInput, "");
    reachedAfterInput();
  });
  pi.on("agent_settled", () => {
    if (!wakeBlocked) return;
    fs.writeFileSync(settled, "");
    reachedSettled();
  });
}
`,
  );
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [fixtureFile],
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  );
  const launch = {
    ...usageLaunch(sessionFile),
    id: firstId,
    rootId: firstId,
    owner,
    cwd,
    agentDir,
    sdk,
    entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
    trusted: true,
    provider: "stop-input-test",
    model: "m1",
    prompt: "First delegated run",
  };
  write(path.join(firstDir, "launch.json"), launch);
  enqueue(base, launch, { action: "run" });
  const runtimeDir = fs.mkdtempSync(
    path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
  );
  const child = spawn(process.execPath, [runnerPath, base, firstId, "tok-stop-input", firstId], {
    cwd,
    env: {
      ...childEnvironment(launch),
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      PI_INTERCOM_RUNTIME_DIR: runtimeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => undefined);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(`${runtimeDir}-agents`, { recursive: true, force: true });
  });
  const waitForFile = (file: string, label: string, timeout = 15_000) =>
    t.waitFor(
      () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
      { timeout },
    );
  const resultOf = (id: string) =>
    record(JSON.parse(fs.readFileSync(path.join(base, id, "result.json"), "utf8")));
  const outputOf = (id: string) => fs.readFileSync(path.join(base, id, "output.txt"), "utf8");

  await waitForFile(path.join(firstDir, "result.json"), "first result.json");
  assert.equal(resultOf(firstId).status, "completed", `first run failed: ${stderr}`);
  assert.equal(outputOf(firstId), "FIRST_OK");
  const gitDone = () =>
    fs.existsSync(gitDoneLog)
      ? fs.readFileSync(gitDoneLog, "utf8").split("\n").filter(Boolean).length
      : 0;
  const gitBefore = gitDone();
  fs.writeFileSync(holdGitFile, "");
  const secondLaunch = successor(base, launch, "Blocked continuation");
  assert.ok(secondLaunch);
  const secondId = secondLaunch.id;
  const secondDir = runDirectory(base, secondId);
  enqueue(base, secondLaunch, { action: "run" });
  await waitForFile(inputFile, "separate native prompt input preflight");
  assert.equal(
    fs.existsSync(path.join(admissionsDir, `${secondId}.json`)),
    true,
    "the continuation must have been admitted before the separate prompt blocked its join",
  );
  assert.equal(
    fs.existsSync(unexpectedFile),
    false,
    "the continuation must remain parked on native turn waiting, not submit a prompt",
  );
  fs.writeFileSync(releaseGitFile, "");
  await t.waitFor(
    () =>
      assert.ok(
        gitDone() >= gitBefore + 2,
        `deferred wake preflight did not join the parked continuation: ${stderr}`,
      ),
    { timeout: 10_000 },
  );
  assert.equal(fs.existsSync(unexpectedFile), false);
  enqueue(base, secondLaunch, { action: "stop", actorToken: "tok-stop-input" });
  await waitForFile(path.join(secondDir, "result.json"), "stopped result.json", 10_000);
  assert.equal(resultOf(secondId).status, "stopped", `stop result failed: ${stderr}`);
  await t.waitFor(
    () =>
      assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        `runner did not exit after stop: ${stderr}`,
      ),
    { timeout: 10_000 },
  );
  assert.equal(
    child.exitCode,
    0,
    `stop exited with ${String(child.exitCode)}/${String(child.signalCode)}: ${stderr}`,
  );
  await waitForFile(afterInputFile, "released native wake input hook");
  if (process.env.PI_COMPAT_HOST !== "fork") {
    await waitForFile(settledFile, "refused native wake settlement");
  }
  assert.equal(
    fs.existsSync(extraCallFile),
    false,
    `no model request may start after stop: ${stderr}`,
  );
});

interface CompletionRunner {
  readonly workDir: string;
  readonly controlDir: string;
  readonly base: string;
  readonly firstId: string;
  readonly firstDir: string;
  readonly token: string;
  readonly launch: ReturnType<typeof usageLaunch>;
  readonly child: ReturnType<typeof spawn>;
  readonly stderr: () => string;
  readonly waitForFile: (file: string, label: string, timeout?: number) => Promise<void>;
  readonly resultOf: (id: string) => Record<string, unknown>;
  readonly outputOf: (id: string) => string;
}

function startCompletionRunner(
  t: TestContext,
  options: {
    readonly prefix: string;
    readonly provider: string;
    readonly prompt: string;
    readonly settings?: Record<string, unknown>;
    readonly extension: (paths: {
      readonly piAiUrl: string;
      readonly workDir: string;
      readonly controlDir: string;
      readonly base: string;
      readonly firstId: string;
      readonly firstDir: string;
      readonly token: string;
    }) => string;
    readonly environment?: (paths: {
      readonly workDir: string;
      readonly controlDir: string;
    }) => Record<string, string>;
  },
): CompletionRunner {
  const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
  const sdk = fs.realpathSync(packageRoot());
  const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `runner-${options.prefix}-`));
  const agentDir = path.join(workDir, "agent-dir");
  const cwd = path.join(workDir, "cwd");
  const controlDir = path.join(workDir, "control");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  const owner = `owner-${options.prefix}`;
  const base = ownerDirectory(agentDir, owner);
  const firstId = `run-${options.prefix}-first`;
  const firstDir = runDirectory(base, firstId);
  const token = `tok-${options.prefix}`;
  const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
  fs.writeFileSync(
    fixtureFile,
    options.extension({ piAiUrl, workDir, controlDir, base, firstId, firstDir, token }),
  );
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [fixtureFile],
      compaction: { enabled: false },
      retry: { enabled: false },
      ...options.settings,
    }),
  );
  const sessionFile = path.join(firstDir, "child.jsonl");
  fs.mkdirSync(firstDir, { recursive: true });
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: `gen-${options.prefix}`,
    attached: true,
  });
  const launch = {
    ...usageLaunch(sessionFile),
    id: firstId,
    rootId: firstId,
    owner,
    cwd,
    agentDir,
    sdk,
    entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
    trusted: true,
    provider: options.provider,
    model: "m1",
    prompt: options.prompt,
  };
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: launch.sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
  );
  write(path.join(firstDir, "launch.json"), launch);
  enqueue(base, launch, { action: "run" });
  const runtimeDir = fs.mkdtempSync(
    path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
  );
  const child = spawn(process.execPath, [runnerPath, base, firstId, token, firstId], {
    cwd,
    env: {
      ...childEnvironment(launch),
      PI_INTERCOM_RUNTIME_DIR: runtimeDir,
      ...options.environment?.({ workDir, controlDir }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => undefined);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(`${runtimeDir}-agents`, { recursive: true, force: true });
  });
  return {
    workDir,
    controlDir,
    base,
    firstId,
    firstDir,
    token,
    launch,
    child,
    stderr: () => stderr,
    waitForFile: (file, label, timeout = 15_000) =>
      t.waitFor(
        () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
        { timeout },
      ),
    resultOf: (id) =>
      record(JSON.parse(fs.readFileSync(path.join(base, id, "result.json"), "utf8"))),
    outputOf: (id) => fs.readFileSync(path.join(base, id, "output.txt"), "utf8"),
  };
}

nodeTest(
  "agent_end follow-up starting a second native turn does not stall the next continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "agent-end-followup",
      provider: "agent-end-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, workDir }) => {
        const requests = path.join(workDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({ provider: "agent-end-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  const outputs = ["FIRST_OK", "FOLLOWUP_OK", "SECOND_OK"];
  provider.setResponses(Array.from({ length: 6 }, () => () => {
    const call = ++calls;
    const output = outputs[call - 1] ?? "UNEXPECTED";
    fs.appendFileSync(requests, call + ":" + output + "\\n");
    return fauxAssistantMessage(output);
  }));
  pi.registerProvider(provider.provider);
  let followUpQueued = false;
  pi.on("agent_end", () => {
    if (followUpQueued) return;
    followUpQueued = true;
    pi.sendMessage({ customType: "agent-end-followup", content: "After agent end", display: false }, { triggerTurn: true });
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId).status,
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(path.join(secondDir, "result.json"), "second result.json");
    assert.equal(
      runner.resultOf(second.id).status,
      "completed",
      `second run failed: ${runner.stderr()}`,
    );
    assert.equal(runner.outputOf(second.id), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(path.join(runner.workDir, "requests.log"), "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:FOLLOWUP_OK", "3:SECOND_OK"],
      "the agent_end follow-up completes inside the same settlement before the continuation runs",
    );
  },
);

nodeTest(
  "a failing first deferred action does not wedge the next queued continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "deferred-reject",
      provider: "deferred-reject-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const control = controlDir;
        const wake = path.join(controlDir, "wake");
        const settled = path.join(controlDir, "settled");
        const rejected = path.join(controlDir, "rejected");
        const afterRejection = path.join(controlDir, "after-rejection");
        const secondStarted = path.join(controlDir, "second-started");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const control = ${JSON.stringify(control)};
const wake = ${JSON.stringify(wake)};
const settled = ${JSON.stringify(settled)};
const rejected = ${JSON.stringify(rejected)};
const afterRejection = ${JSON.stringify(afterRejection)};
const secondStarted = ${JSON.stringify(secondStarted)};
export default function (pi) {
  const provider = fauxProvider({ provider: "deferred-reject-test", models: [{ id: "m1", reasoning: false }] });
  const reply = (context) => {
    const text = JSON.stringify(context.messages.at(-1)?.content ?? "");
    if (text.includes("First delegated run")) return fauxAssistantMessage("FIRST_OK");
    if (text.includes("Native wake")) return fauxAssistantMessage("WAKE_OK");
    if (text.includes("Second deferred")) return fauxAssistantMessage("DEFERRED_TWO_OK");
    if (text.includes("Second delegated run")) return fauxAssistantMessage("SECOND_OK");
    return fauxAssistantMessage("UNEXPECTED");
  };
  provider.setResponses(Array.from({ length: 10 }, () => reply));
  pi.registerProvider(provider.provider);
  let wakeQueued = false, queued = false;
  pi.on("session_start", () => {
    const watcher = fs.watch(control, (_event, name) => {
      if (String(name) !== "wake" || !fs.existsSync(wake)) return;
      fs.rmSync(wake, { force: true });
      wakeQueued = true;
      pi.sendUserMessage("Native wake");
    });
    pi.on("session_shutdown", () => watcher.close());
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "custom" && event.message?.customType === "second-deferred") {
      fs.writeFileSync(secondStarted, "");
    }
    if (event.messageType !== "custom" || event.message?.customType !== "failing-deferred") return;
    Object.defineProperty(event.systemPromptOptions, "selectedTools", {
      configurable: true,
      get() {
        fs.writeFileSync(rejected, "");
        setImmediate(() => fs.writeFileSync(afterRejection, ""));
        throw new Error("malformed before_agent_start draft");
      },
    });
  });
  pi.on("agent_settled", () => {
    if (!wakeQueued || queued) return;
    queued = true;
    fs.writeFileSync(settled, "");
    pi.sendMessage({ customType: "failing-deferred", content: "Failing deferred", display: false }, { triggerTurn: true });
    pi.sendMessage({ customType: "second-deferred", content: "Second deferred", display: false }, { triggerTurn: true });
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId).status,
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    fs.writeFileSync(path.join(runner.controlDir, "wake"), "");
    await runner.waitForFile(path.join(runner.controlDir, "settled"), "deferred queue");
    await runner.waitForFile(path.join(runner.controlDir, "rejected"), "deferred action rejection");
    await runner.waitForFile(
      path.join(runner.controlDir, "after-rejection"),
      "deferred rejection propagation",
    );
    if (process.env.PI_COMPAT_HOST !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "second-started")),
        false,
        "Official Pi abandons the remaining deferred action after the first rejects",
      );
    }
    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(path.join(secondDir, "result.json"), "second result.json", 10_000);
    assert.equal(
      runner.resultOf(second.id).status,
      "completed",
      `second run failed: ${runner.stderr()}`,
    );
    assert.equal(runner.outputOf(second.id), "SECOND_OK");
    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill("SIGTERM");
    }
    await t.waitFor(
      () =>
        assert.ok(
          runner.child.exitCode !== null || runner.child.signalCode !== null,
          `runner did not exit: ${runner.stderr()}`,
        ),
      { timeout: 10_000 },
    );
    const shutdown = record(
      JSON.parse(
        fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
      ),
    );
    assert.ok(Array.isArray(shutdown.errors), "shutdown record must contain observed errors");
    assert.ok(
      shutdown.errors.some(
        (error) =>
          typeof error === "string" && error.includes("malformed before_agent_start draft"),
      ),
      `deferred action rejection was not observed: ${JSON.stringify(shutdown.errors)}`,
    );
    if (process.env.PI_COMPAT_HOST !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "second-started")),
        false,
        "Official Pi abandons the remaining deferred action after the first rejects",
      );
    }
  },
);

nodeTest(
  "stop during the delegated prompt's own input hook exits stopped without corrupting shutdown",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "stop-self-input",
      provider: "stop-self-input-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const input = path.join(controlDir, "input");
        const resolved = path.join(controlDir, "resolved");
        const beforeStart = path.join(controlDir, "before-start");
        const afterInput = path.join(controlDir, "after-input");
        const settled = path.join(controlDir, "settled");
        const extraCall = path.join(controlDir, "extra-model-call");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const input = ${JSON.stringify(input)};
const resolved = ${JSON.stringify(resolved)};
const beforeStart = ${JSON.stringify(beforeStart)};
const afterInput = ${JSON.stringify(afterInput)};
const settled = ${JSON.stringify(settled)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-self-input-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return fauxAssistantMessage(calls === 1 ? "FIRST_OK" : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let releaseInput;
  const gate = new Promise((resolve) => { releaseInput = resolve; });
  let reachedAfterInput;
  const afterInputReached = new Promise((resolve) => { reachedAfterInput = resolve; });
  let reachedSettled;
  const settledReached = new Promise((resolve) => { reachedSettled = resolve; });
  let blocked = false;
  pi.on("input", async (event) => {
    if (event.text !== "Blocked continuation" || blocked) return;
    blocked = true;
    fs.writeFileSync(input, "");
    await gate;
    fs.writeFileSync(resolved, "");
  });
  pi.on("input", (event) => {
    if (!blocked || event.text !== "Blocked continuation") return;
    fs.writeFileSync(afterInput, "");
    reachedAfterInput();
  });
  pi.on("before_agent_start", () => {
    if (!blocked) return;
    fs.writeFileSync(beforeStart, "");
  });
  pi.on("agent_settled", () => {
    if (!blocked) return;
    fs.writeFileSync(settled, "");
    reachedSettled();
  });
  pi.on("session_shutdown", async () => {
    if (!blocked) return;
    releaseInput();
    // Official Pi runs the late preflight and settles the aborted turn; Fitch Pi closes turn
    // admission before session_shutdown, so its late input preflight is the deepest path.
    await (process.env.PI_COMPAT_HOST === "fork" ? afterInputReached : settledReached);
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId).status,
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    const journalAssistantTurns = () =>
      fs
        .readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => record(JSON.parse(line)))
        .filter(
          (entry) => entry.message !== undefined && record(entry.message).role === "assistant",
        ).length;
    const turnsBefore = journalAssistantTurns();
    const second = successor(runner.base, runner.launch, "Blocked continuation");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(
      path.join(runner.controlDir, "input"),
      "delegated prompt input preflight",
    );
    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(path.join(secondDir, "result.json"), "stopped result.json", 10_000);
    assert.equal(
      runner.resultOf(second.id).status,
      "stopped",
      `stop result failed: ${runner.stderr()}`,
    );
    await runner.waitForFile(path.join(runner.controlDir, "resolved"), "released input hook");
    await runner.waitForFile(path.join(runner.controlDir, "after-input"), "late input preflight");
    if (process.env.PI_COMPAT_HOST !== "fork") {
      await runner.waitForFile(path.join(runner.controlDir, "settled"), "late prompt settlement");
    }
    await t.waitFor(
      () =>
        assert.ok(
          runner.child.exitCode !== null || runner.child.signalCode !== null,
          `runner did not exit after stop: ${runner.stderr()}`,
        ),
      { timeout: 10_000 },
    );
    assert.equal(
      runner.child.exitCode,
      0,
      `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
    );
    if (process.env.PI_COMPAT_HOST !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "before-start")),
        true,
        `the late before_agent_start path was not reached: ${runner.stderr()}`,
      );
    }
    const shutdown = record(
      JSON.parse(
        fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
      ),
    );
    assert.deepEqual(shutdown.errors, [], `stop shutdown recorded errors: ${runner.stderr()}`);
    assert.equal(
      journalAssistantTurns(),
      turnsBefore,
      `the stopped continuation must not reach the model: ${runner.stderr()}`,
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8"),
      /Blocked continuation/u,
      "the stopped continuation must not be committed to the journal",
    );
    assert.equal(
      fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
      false,
      "the stopped continuation must not call the model",
    );
  },
);

nodeTest(
  "stopping a streaming delegated turn preserves committed partial output and usage",
  async (t) => {
    const full = "streamed-partial-output-".repeat(300);
    const runner = startCompletionRunner(t, {
      prefix: "stop-streaming",
      provider: "stop-streaming-test",
      prompt: "Streaming delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const streaming = path.join(controlDir, "streaming");
        const requests = path.join(controlDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const full = ${JSON.stringify(full)};
const streaming = ${JSON.stringify(streaming)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "stop-streaming-test",
    models: [{ id: "m1", reasoning: false }],
    tokensPerSecond: 50,
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    fs.appendFileSync(requests, calls + "\\n");
    return fauxAssistantMessage(calls === 1 ? full : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let marked = false;
  pi.on("message_update", (event) => {
    if (marked || event.assistantMessageEvent?.type !== "text_delta") return;
    marked = true;
    fs.writeFileSync(streaming, "");
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.controlDir, "streaming"), "first streamed delta");
    enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(
      path.join(runner.firstDir, "result.json"),
      "stopped result.json",
      10_000,
    );
    const result = runner.resultOf(runner.firstId);
    assert.equal(result.status, "stopped", `stop result failed: ${runner.stderr()}`);
    const output = runner.outputOf(runner.firstId);
    assert.ok(
      output.length > 0,
      `stopped streaming turn must preserve partial output: ${runner.stderr()}`,
    );
    assert.ok(full.startsWith(output), "partial output must be a prefix of the committed response");
    assert.ok(output.length < full.length, "stopped streaming turn must not finish the response");
    assert.equal(result.accountingError, undefined);
    assert.equal(result.accountingPending, undefined);
    assert.ok(
      typeof result.terminalEntryId === "string" && result.terminalEntryId.length > 0,
      "the aborted assistant message must be the committed terminal entry",
    );
    const contributions = array(result.contributions);
    assert.equal(contributions.length, 1, "the aborted assistant turn must carry its usage");
    const usage = record(record(contributions[0]).usage);
    assert.ok(numberValue(usage.output) > 0, "aborted assistant usage must include output tokens");
    assert.ok(numberValue(usage.totalTokens) > 0, "aborted assistant usage must include totals");
    assert.equal(
      fs.readFileSync(path.join(runner.controlDir, "requests.log"), "utf8"),
      "1\n",
      "the stopped streaming turn must not issue another model request",
    );
  },
);

nodeTest("stopping during retry backoff preserves the committed provider error", async (t) => {
  const providerError = "429 too many requests: quota reached";
  const runner = startCompletionRunner(t, {
    prefix: "stop-retry",
    provider: "stop-retry-test",
    prompt: "Retrying delegated run",
    settings: {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
    },
    extension: ({ piAiUrl, controlDir }) => {
      const errorSeen = path.join(controlDir, "error-seen");
      const extraCall = path.join(controlDir, "extra-model-call");
      return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const errorSeen = ${JSON.stringify(errorSeen)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-retry-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 3 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: ${JSON.stringify(providerError)} })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  pi.on("agent_end", (event) => {
    if (fs.existsSync(errorSeen)) return;
    for (const message of event.messages) {
      if (message.role === "assistant" && message.stopReason === "error") {
        fs.writeFileSync(errorSeen, message.errorMessage ?? "");
      }
    }
  });
}
`;
    },
  });
  await runner.waitForFile(path.join(runner.controlDir, "error-seen"), "provider error");
  enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
  await runner.waitForFile(
    path.join(runner.firstDir, "result.json"),
    "stopped result.json",
    10_000,
  );
  const result = runner.resultOf(runner.firstId);
  assert.equal(result.status, "stopped", `stop result failed: ${runner.stderr()}`);
  assert.equal(
    result.error,
    providerError,
    `stop must preserve the committed provider error: ${runner.stderr()}`,
  );
  assert.equal(
    fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
    false,
    `stop during backoff must not issue a retry: ${runner.stderr()}`,
  );
  await t.waitFor(
    () =>
      assert.ok(
        runner.child.exitCode !== null || runner.child.signalCode !== null,
        `runner did not exit after stop: ${runner.stderr()}`,
      ),
    { timeout: 10_000 },
  );
  assert.equal(
    runner.child.exitCode,
    0,
    `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
  );
});

nodeTest(
  "stop-abandoned preflight cancels post-stop compaction without a model request",
  async (t) => {
    const large = "y".repeat(4000);
    const runner = startCompletionRunner(t, {
      prefix: "stop-compact",
      provider: "stop-compact-test",
      prompt: `First delegated run ${"x".repeat(4000)}`,
      settings: {
        retry: { enabled: false },
        compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
      },
      environment: ({ workDir, controlDir }) => {
        const fakeBin = path.join(workDir, "bin");
        fs.mkdirSync(fakeBin, { recursive: true });
        const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        const holdGit = path.join(controlDir, "hold-git");
        const releaseGit = path.join(controlDir, "release-git");
        const gitBlocked = path.join(controlDir, "git-blocked");
        fs.writeFileSync(
          path.join(fakeBin, "git"),
          [
            "#!/bin/sh",
            `if [ -e ${JSON.stringify(holdGit)} ] && [ ! -e ${JSON.stringify(releaseGit)} ]; then`,
            `  : > ${JSON.stringify(gitBlocked)}`,
            `  while [ -e ${JSON.stringify(holdGit)} ] && [ ! -e ${JSON.stringify(releaseGit)} ]; do sleep 0.01; done`,
            "fi",
            `exec ${JSON.stringify(realGit)} "$@"`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        return { PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}` };
      },
      extension: ({ piAiUrl, controlDir, firstDir, token }) => {
        const input = path.join(controlDir, "input");
        const beforeStart = path.join(controlDir, "before-start");
        const compactionCancelled = path.join(controlDir, "compaction-cancelled");
        const extraCall = path.join(controlDir, "extra-model-call");
        const stopping = path.join(firstDir, `stopping-${token}.json`);
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const input = ${JSON.stringify(input)};
const beforeStart = ${JSON.stringify(beforeStart)};
const compactionCancelled = ${JSON.stringify(compactionCancelled)};
const extraCall = ${JSON.stringify(extraCall)};
const stopping = ${JSON.stringify(stopping)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "stop-compact-test",
    models: [{ id: "m1", reasoning: false, contextWindow: 512, maxTokens: 128 }],
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage(${JSON.stringify(large)}, { stopReason: "aborted" })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let releaseInput;
  const gate = new Promise((resolve) => { releaseInput = resolve; });
  let blocked = false;
  let released = false;
  const watcher = setInterval(() => {
    if (released || !fs.existsSync(stopping)) return;
    released = true;
    clearInterval(watcher);
    releaseInput();
  }, 5);
  pi.on("session_shutdown", () => clearInterval(watcher));
  pi.on("input", async (event) => {
    if (event.text !== "Blocked continuation" || blocked) return;
    blocked = true;
    fs.writeFileSync(input, "");
    await gate;
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user" && String(event.prompt ?? "").includes("Blocked continuation")) {
      fs.writeFileSync(beforeStart, "");
    }
  });
  pi.on("session_compact_failed", (event) => {
    fs.writeFileSync(compactionCancelled, JSON.stringify(event));
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    const second = successor(runner.base, runner.launch, "Blocked continuation");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(path.join(runner.controlDir, "input"), "blocked input preflight");
    fs.writeFileSync(path.join(runner.controlDir, "hold-git"), "");
    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(path.join(runner.controlDir, "git-blocked"), "held terminal git work");
    await runner.waitForFile(
      path.join(runner.controlDir, "before-start"),
      "released late input preflight",
    );
    assert.equal(
      fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
      false,
      `post-stop compaction must not call the model: ${runner.stderr()}`,
    );
    fs.writeFileSync(path.join(runner.controlDir, "release-git"), "");
    await runner.waitForFile(path.join(secondDir, "result.json"), "stopped result.json", 10_000);
    assert.equal(
      runner.resultOf(second.id).status,
      "stopped",
      `stop result failed: ${runner.stderr()}`,
    );
    await t.waitFor(
      () =>
        assert.ok(
          runner.child.exitCode !== null || runner.child.signalCode !== null,
          `runner did not exit after stop: ${runner.stderr()}`,
        ),
      { timeout: 10_000 },
    );
    assert.equal(
      runner.child.exitCode,
      0,
      `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
    );
    const cancelled = record(
      JSON.parse(fs.readFileSync(path.join(runner.controlDir, "compaction-cancelled"), "utf8")),
    );
    assert.equal(cancelled.reason, "threshold");
    assert.equal(cancelled.aborted, true);
    assert.equal(
      fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
      false,
      `post-stop compaction must not call the model: ${runner.stderr()}`,
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8"),
      /"type":"compaction"/u,
      "cancelled compaction must not append a compaction entry",
    );
    const shutdown = record(
      JSON.parse(
        fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
      ),
    );
    assert.deepEqual(shutdown.errors, [], `stop shutdown recorded errors: ${runner.stderr()}`);
  },
);
