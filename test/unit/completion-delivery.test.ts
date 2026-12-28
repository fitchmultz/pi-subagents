import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionCompactEvent } from "@earendil-works/pi-coding-agent";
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
import { enqueue, ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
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
  "runner never hangs on deferred prompt rejection across preflightRejected and silent settlement fallback",
  async (t) => {
    const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
    const hostUrl = new URL("../../src/agent/host.ts", import.meta.url).href;
    const sdk = fs.realpathSync(packageRoot());
    const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;

    const runScenario = async (mode: "auth-error" | "busy-retry" | "silent-settlement") => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `runner-deferred-${mode}-`));
      const agentDir = path.join(workDir, "agent-dir");
      const extDir = path.join(agentDir, "extensions");
      const cwd = path.join(workDir, "cwd");
      fs.mkdirSync(extDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const owner = `owner-${mode}`;
      const base = ownerDirectory(agentDir, owner);
      const id = `run-${mode}`;
      const dir = runDirectory(base, id);
      const sessionFile = path.join(dir, "child.jsonl");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(sessionFile, "");
      write(path.join(base, "attachment.json"), {
        ...ownIdentity(),
        generation: `gen-${mode}`,
        attached: true,
      });
      const providerFile = path.join(extDir, "provider.mjs");
      fs.writeFileSync(
        providerFile,
        `import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "deferred-test",
    models: [{ id: "m1", reasoning: false }],
  });
  provider.setResponses([fauxAssistantMessage("DEFERRED_OK_${mode}")]);
  pi.registerProvider(provider.provider);
}
`,
      );
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ extensions: [providerFile] }),
      );
      const callsFile = path.join(workDir, "prompt-calls.json");
      const preloadFile = path.join(workDir, "preload.mjs");
      fs.writeFileSync(
        preloadFile,
        `import * as fs from "node:fs";
import { selectWorkerSDK } from ${JSON.stringify(hostUrl)};
const mode = ${JSON.stringify(mode)};
const callsFile = ${JSON.stringify(callsFile)};
const { AgentSession } = await selectWorkerSDK(${JSON.stringify(sdk)}).load();
const originalPrompt = AgentSession.prototype.prompt;
let calls = 0;
let sawPreflightRejected = false;
const recordCalls = () => {
  fs.writeFileSync(callsFile, JSON.stringify({ calls, sawPreflightRejected }));
};
AgentSession.prototype.prompt = async function patchedPrompt(text, options) {
  calls += 1;
  if (typeof options?.preflightRejected === "function") {
    sawPreflightRejected = true;
  }
  recordCalls();
  if (calls === 1) {
    if (mode === "auth-error" || mode === "busy-retry") {
      this._isEmittingAgentSettled = true;
      setTimeout(() => {
        this._isEmittingAgentSettled = false;
        options?.preflightRejected?.();
      }, 20);
      return;
    }
    this._isEmittingAgentSettled = true;
    const withoutRejected = options === undefined ? undefined : { ...options, preflightRejected: undefined };
    const deferredResult = await originalPrompt.call(this, text, withoutRejected);
    setTimeout(() => {
      const controller = new AbortController();
      this._compactionAbortController = controller;
      void this._emitAgentSettled()
        .catch(() => undefined)
        .finally(() => {
          if (this._compactionAbortController === controller) {
            this._compactionAbortController = undefined;
          }
        });
    }, 20);
    return deferredResult;
  }
  if (mode === "auth-error") {
    if (!this.isIdle || this._isEmittingAgentSettled) {
      throw new Error("Retried before idle");
    }
    throw new Error("Simulated persistent auth failure");
  }
  return originalPrompt.call(this, text, options);
};
`,
      );
      const launch = {
        ...usageLaunch(sessionFile),
        id,
        rootId: id,
        owner,
        cwd,
        agentDir,
        sdk,
        entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
        trusted: true,
        provider: "deferred-test",
        model: "m1",
        prompt: `Run ${mode}`,
      };
      write(path.join(dir, "launch.json"), launch);
      enqueue(base, launch, { action: "run" });
      const runtimeDir = fs.mkdtempSync(
        path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
      );
      const inheritedNodeOptions = process.env.NODE_OPTIONS ?? "";
      const env = {
        ...childEnvironment(launch),
        PI_INTERCOM_RUNTIME_DIR: runtimeDir,
        NODE_OPTIONS: `${inheritedNodeOptions} --import=${pathToFileURL(preloadFile).href}`.trim(),
      };
      const child = spawn(process.execPath, [runnerPath, base, id, `tok-${mode}`, id], {
        cwd,
        env,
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
      const resultFile = path.join(dir, "result.json");
      await t.waitFor(
        () => {
          assert.equal(fs.existsSync(resultFile), true, `result.json not written yet: ${stderr}`);
        },
        { timeout: 15_000 },
      );
      const result = record(JSON.parse(fs.readFileSync(resultFile, "utf8")));
      assert.equal(
        fs.existsSync(callsFile),
        true,
        `prompt was never called; result=${JSON.stringify(result)}, stderr=${stderr}`,
      );
      const stats = record(JSON.parse(fs.readFileSync(callsFile, "utf8")));
      const outputFile = path.join(dir, "output.txt");
      const output = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, "utf8") : "";
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
      return { result, stats, output };
    };

    const auth = await runScenario("auth-error");
    assert.equal(auth.stats.sawPreflightRejected, true);
    assert.equal(auth.stats.calls, 2, "an idle retry surfaces the actual preflight error");
    assert.equal(auth.result.status, "failed");
    assert.match(text(auth.result.error), /Simulated persistent auth failure/);

    const busy = await runScenario("busy-retry");
    assert.equal(busy.stats.sawPreflightRejected, true);
    assert.equal(busy.stats.calls, 2, "busy preflightRejected retries once idle");
    assert.equal(busy.result.status, "completed");
    assert.match(busy.output, /DEFERRED_OK_busy-retry/);

    const silent = await runScenario("silent-settlement");
    assert.equal(
      silent.stats.calls,
      3,
      "initial deferred prompt, rejected settlement replay, and recovered retry",
    );
    assert.equal(silent.result.status, "completed");
    assert.match(silent.output, /DEFERRED_OK_silent-settlement/);
  },
);
