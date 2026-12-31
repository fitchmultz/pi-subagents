import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { CodexAppServerPool } from "../../src/pi-intercom/codex/app-server.ts";
import type { LastMessageQuery } from "../../src/pi-intercom/types.ts";
import { text } from "../support/assertions.ts";
import { sampleCodexSession } from "../support/pi-intercom-harnesses.ts";

nodeTest("Codex app-server exposes thread metadata and completed reply pages", async (t) => {
  using root = mkdtempDisposableSync(path.join(text(process.env["HOME"]), "app-server-"));
  const exe = path.join(root.path, "codex.mjs");
  writeFileSync(
    exe,
    `#!${process.execPath}
import { createInterface } from "node:readline";
const answer = (id, phase, text) => ({ id, status: "completed", error: null, items: [{ type: "agentMessage", phase, text }] });
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const respond = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") return respond({ userAgent: "fixture" });
  if (method === "thread/read") {
    return respond({ thread: { id: params.threadId, name: "AppServer Thread Title",
      preview: "Preview fallback", createdAt: params.threadId === "millis" ? 1700000000123 : 1700000000 } });
  }
  if (method !== "thread/turns/list") throw new Error("Unexpected method " + method);
  switch (params.threadId) {
    case "thread-cycle": return respond({ data: [], nextCursor: "same-cursor" });
    case "thread-rpc-error":
      return console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "store unavailable" } }));
    case "thread-exit": process.exit(1);
    case "only-commentary": return respond({ data: [answer("thinking", "commentary", "Thinking aloud")], nextCursor: null });
  }
  if (params.cursor === "page-2") {
    return respond({ data: [answer("turn-older", "final_answer", "Older completed answer.")], nextCursor: null });
  }
  const final = answer("turn-1", "final_answer", "AppServer completed response body.");
  final.items.unshift({ type: "agentMessage", phase: "commentary", text: "Working..." });
  respond({ data: [{ id: "turn-err", status: "failed", error: { message: "context window exceeded" }, items: [] },
    answer("turn-commentary", "commentary", "Checking files..."), final], nextCursor: "page-2" });
});
`,
    { mode: 0o755 },
  );
  t.mock.property(process, "env", { ...process.env, PI_INTERCOM_CODEX_EXE: exe });
  await using pool = new CodexAppServerPool();
  const threadId = "01a276bb-c431-7c22-a1c2-404e43308592";
  const session = sampleCodexSession();
  const read = (query: LastMessageQuery, id = threadId) =>
    pool.readLastMessage({ threadId: id, codexHome: root.path, session, query });

  assert.deepEqual(await pool.readThreadInfo(threadId, root.path), {
    title: "AppServer Thread Title",
    createdAtMs: 1700000000000,
  });
  assert.equal((await pool.readThreadInfo("millis", root.path)).createdAtMs, 1700000000123);
  assert.equal(await pool.hasActiveTurn(threadId, root.path), false);

  const first = await read({ limit: 18 });
  assert.ok(!("error" in first));
  assert.equal(first.entryId, "turn-1");
  assert.equal(first.text, "AppServer complete");
  assert.equal(first.nextOffset, 18);
  assert.deepEqual(first.latestTurnError, {
    entryId: "turn-err",
    error: "context window exceeded",
  });

  const second = await read({ entryId: "turn-1", offset: 18, limit: 64 });
  assert.ok(!("error" in second));
  assert.equal(second.text, "d response body.");
  assert.equal(second.nextOffset, undefined);

  const older = await read({ entryId: "turn-older" });
  assert.ok(!("error" in older));
  assert.equal(older.entryId, "turn-older");
  assert.equal(older.text, "Older completed answer.");

  const invisible = await read({}, "only-commentary");
  assert.ok(!("error" in invisible));
  assert.equal(invisible.entryId, null);
  assert.equal(invisible.text, "");

  assert.ok("error" in (await read({ entryId: "turn-missing" })));
  for (const [id, query, expected] of [
    ["thread-cycle", { entryId: "turn-far-away" }, /repeated a turn-list pagination cursor/u],
    ["thread-rpc-error", {}, /store unavailable/u],
    ["thread-exit", {}, /Could not read Codex thread history/u],
  ] as const) {
    const result = await read(query, id);
    assert.ok("error" in result, id);
    assert.match(result.error, expected);
  }
});

nodeTest(
  "Codex history shares a single sub-relay deadline across pages without closing other pooled reads",
  async (t) => {
    const dir = text(process.env["HOME"]);
    const exe = path.join(dir, "slow-codex.mjs");
    writeFileSync(
      exe,
      `#!${process.execPath}
import { createInterface } from "node:readline";
let pages = 0;
createInterface({input:process.stdin}).on("line", line => {
  const {id,method} = JSON.parse(line);
  if(id === undefined) return;
  const respond = result => console.log(JSON.stringify({id,result}));
  if(method === "initialize") return respond({});
  if(method === "thread/read") {
    respond({thread:{name:"pages: " + pages}});
    return;
  }
  const page = ++pages;
  setTimeout(()=>respond({data:[],nextCursor:page<3 ? String(page) : null}), 2600);
});
`,
      { mode: 0o755 },
    );
    t.mock.property(process, "env", { ...process.env, PI_INTERCOM_CODEX_EXE: exe });
    await using pool = new CodexAppServerPool();
    const started = performance.now();
    const result = await pool.readLastMessage({
      threadId: "slow",
      codexHome: dir,
      session: sampleCodexSession(),
      query: {},
    });
    const elapsed = performance.now() - started;
    assert.equal((await pool.readThreadInfo("other", dir)).title, "pages: 2");
    assert.ok("error" in result);
    assert.match(result.error, /timed out/i);
    assert.ok(elapsed < 5000, `broker deadline exceeded: ${elapsed}ms`);
  },
);
