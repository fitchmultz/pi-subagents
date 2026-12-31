import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { scanRangeFromTail } from "../../src/pi-intercom/harness/delivery.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeIt(
  "readAgyLastMessage reads large transcripts from tail in bounded chunks across UTF-8 boundaries",
  (t) => {
    const dir = testDirectory(t, "ps-agy-tail-");
    const transcriptPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");
    const fillerLines: string[] = [];
    const padding = "界👩‍💻".repeat(400);
    for (let i = 1; i <= 80; i += 1) {
      fillerLines.push(
        JSON.stringify({
          step_index: i,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `step-${i}-${padding}`,
        }),
      );
    }
    fillerLines.push(
      JSON.stringify({
        step_index: 81,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "truncated preview",
        truncated_fields: ["content"],
      }),
    );
    fs.writeFileSync(transcriptPath, `${fillerLines.join("\n")}\n`);

    const fullLines = fillerLines.slice(0, -1);
    fullLines.push(
      JSON.stringify({
        step_index: 81,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "complete UTF-8 final response 界👩‍💻",
      }),
    );
    fs.writeFileSync(fullPath, `${fullLines.join("\n")}\n`);
    assert.ok(fs.statSync(transcriptPath).size > 128 * 1024);

    const readFileSpy = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const session: SessionInfo = { id: "agy-conv1", name: "agy", cwd: dir, model: "agy" };
      const result = readAgyLastMessage(transcriptPath, session, {});
      assert.ok(!("error" in result));
      assert.equal(result.entryId, "step-81");
      assert.equal(result.text, "complete UTF-8 final response 界👩‍💻");
      assert.equal(readFileSpy.mock.callCount(), 0, "tail reader must not call fs.readFileSync");
    } finally {
      readFileSpy.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeIt(
  "scanRangeFromTail handles multi-chunk lines, CRLF/UTF-8 boundaries, short reads, and empty ranges",
  (t) => {
    const dir = testDirectory(t, "scan-tail-");
    const file = path.join(dir, "lines.txt");
    // Build a multi-chunk line (> 192 KiB) with CRLF and 4-byte UTF-8 across 64 KiB boundaries.
    const padA = "a".repeat(65_534);
    const padB = "b".repeat(65_535);
    const longLine = `${padA}🐈${padB}`;
    const content = `first\r\n${longLine}\r\nthird-tail`;
    fs.writeFileSync(file, content, "utf8");
    const raw = Buffer.from(content, "utf8");
    const fd = fs.openSync(file, "r");
    t.after(() => fs.closeSync(fd));

    // 1. Empty range (end <= start) must not read from fd.
    let readCalls = 0;
    const origReadSync = fs.readSync;
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
      readCalls += 1;
      return origReadSync(...args);
    });
    syncBuiltinESMExports();
    const prefixOnly = scanRangeFromTail(
      { fd, start: 10, end: 10, prefix: Buffer.from("pref") },
      () => false,
    );
    assert.equal(readCalls, 0);
    assert.equal(prefixOnly.toString("utf8"), "pref");
    t.mock.restoreAll();
    syncBuiltinESMExports();

    // 2. Multi-chunk scan preserves exact lines, offsets, CRLF, UTF-8, and trailing buffer.
    const rows: Array<{ line: string; offset: number }> = [];
    const trailing = scanRangeFromTail({ fd, start: 0, end: raw.length }, (line, byteOffset) => {
      rows.push({ line, offset: byteOffset });
      return false;
    });
    assert.equal(trailing.toString("utf8"), "third-tail");
    assert.deepEqual(rows, [
      { line: "third-tail", offset: raw.indexOf("third-tail") },
      { line: longLine, offset: Buffer.byteLength("first\r\n") },
      { line: "first", offset: 0 },
    ]);

    // 3. Short fs.readSync calls (returning at most 19 bytes per call) reconstruct every byte.
    const shortFile = path.join(dir, "short.txt");
    const shortContent = "alpha\r\nbeta-🐈-gamma\ndelta";
    fs.writeFileSync(shortFile, shortContent, "utf8");
    const shortRaw = Buffer.from(shortContent, "utf8");
    const shortFd = fs.openSync(shortFile, "r");
    t.after(() => fs.closeSync(shortFd));
    let shortReadCalls = 0;
    const realReadSync = fs.readSync;
    t.mock.method(
      fs,
      "readSync",
      (
        targetFd: number,
        buf: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: fs.ReadPosition | null,
      ) => {
        shortReadCalls += 1;
        return realReadSync(targetFd, buf, offset, Math.min(length, 19), position);
      },
    );
    syncBuiltinESMExports();
    const shortRows: Array<{ line: string; offset: number }> = [];
    const shortTrailing = scanRangeFromTail(
      { fd: shortFd, start: 0, end: shortRaw.length },
      (line, byteOffset) => {
        shortRows.push({ line, offset: byteOffset });
        return false;
      },
    );
    assert.ok(shortReadCalls > 1, `Expected multiple short readSync calls, got ${shortReadCalls}`);
    assert.equal(shortTrailing.toString("utf8"), "delta");
    assert.deepEqual(shortRows, [
      { line: "delta", offset: shortRaw.indexOf("delta") },
      { line: "beta-🐈-gamma", offset: Buffer.byteLength("alpha\r\n") },
      { line: "alpha", offset: 0 },
    ]);
  },
);
