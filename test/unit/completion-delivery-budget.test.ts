import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test as nodeTest } from "node:test";
import {
  allocateCompletionBudgets,
  computeWaveBudget,
  formatCompletionOutput,
} from "../../src/agent/completion-budget.ts";
import { runsSchema } from "../../src/agent/tool-schemas.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import { readMessageText } from "../../src/shared/message-text.ts";
import { readOutputPage } from "../../src/shared/output-page.ts";
import { record, text } from "../support/assertions.ts";
import { createReportFixture, KiB } from "../support/completion-delivery.ts";

const compaction = { enabled: true, reserveTokens: 30_000, keepRecentTokens: 12_000 };

nodeTest("waves share pre-compaction room with the parent and debit dispatched bytes once", () => {
  const usage = { contextWindow: 100_000, tokens: 50_000 };
  const cases = [
    [usage, 4_000, compaction, 36_000],
    [usage, 0, { ...compaction, enabled: false }, 100_000],
    [{ ...usage, tokens: null }, 0, compaction, 116_000],
    [undefined, 20 * KiB, compaction, 76 * KiB],
    [{ ...usage, contextWindow: 0 }, 0, compaction, 96 * KiB],
    [usage, 50_000, compaction, 0],
  ] as const;
  for (const [contextUsage, debited, settings, expected] of cases) {
    assert.equal(computeWaveBudget(contextUsage, debited, settings), expected);
  }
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

nodeTest("fitting batches deliver whole reports without an artificial wave cap", (t) => {
  const millionBudget = computeWaveBudget(
    { contextWindow: 1_000_000, tokens: 100_000 },
    0,
    compaction,
  );
  assert.equal(millionBudget, 1_740_000);
  for (const [budget, sizesKiB] of [
    [millionBudget, Array<number>(4).fill(96)],
    [128 * KiB, [...Array<number>(10).fill(2), 45, 45]],
  ] as const) {
    const { finish, scan } = createReportFixture(t);
    for (const [index, size] of sizesKiB.entries()) {
      finish(String.fromCharCode(97 + (index % 26)).repeat(size * KiB));
    }
    const { notices, deferredCount } = scan(budget);
    assert.equal(deferredCount, 0);
    assert.deepEqual(
      notices.map((notice) => notice.inlineBytes),
      sizesKiB.map((size) => size * KiB),
    );
    for (const notice of notices) {
      assert.equal(record(record(notice.message.details)["page"])["truncated"], false);
    }
  }
});

nodeTest(
  "52 and 85 KiB single reports are inline once, without a gap or a second copy in details",
  (t) => {
    for (const size of [52, 85]) {
      const { finish, scan } = createReportFixture(t);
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
    const { finish, scan, sessionManager } = createReportFixture(t);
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

nodeTest(
  "140 KiB report preserves its conclusion and bounded inspect reconstructs exactly the missing bytes",
  (t) => {
    const { finish, scan, base } = createReportFixture(t);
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
  const { file } = createReportFixture(t).finish(head + middle + tail);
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
  const { file } = createReportFixture(t).finish("😀".repeat(1024 + 64));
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
  assert.doesNotMatch(split.text, /\uFFFD/u);
  assert.equal(split.page.nextOffset % 4, 0);
  assert.equal((split.page.tailOffset ?? -1) % 4, 0);
});

nodeTest("a stray continuation byte preserves the true excerpt boundaries", (t) => {
  const { file } = createReportFixture(t).finish("");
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
  const { file } = createReportFixture(t).finish("x😀雪tail");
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
