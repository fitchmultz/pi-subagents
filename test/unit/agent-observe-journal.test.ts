import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { formatReadLineRange, SessionManager } from "@earendil-works/pi-coding-agent";
import { ConversationJournal, plainText } from "../../src/agent/journal-tail.ts";
import { savedToolActivity } from "../../src/agent/observe-activity.ts";
import { toolTarget } from "../../src/agent/observe-tool-target.ts";
import { captureJournalPrefix } from "../../src/shared/journal-prefix.ts";
import { isRecord, recordAt } from "../../src/shared/unknown.ts";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "observe-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "child.jsonl");
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", id: "child-session", version: 3 })}\n`,
  );
  return { root, file };
}

function entry(id: string, parentId: string | null, message: unknown): string {
  return `${JSON.stringify({ type: "message", id, parentId, message })}\n`;
}

function append(file: string, id: string, parentId: string | null, message: unknown): void {
  fs.appendFileSync(file, entry(id, parentId, message));
}

nodeTest(
  "native migration invalidates older journal offsets before refresh or projection",
  async (t) => {
    const { root, file } = fixture(t);
    fs.writeFileSync(
      file,
      [
        {
          type: "session",
          id: "child-session",
          version: 1,
          timestamp: new Date(0).toISOString(),
          cwd: root,
        },
        {
          type: "message",
          timestamp: new Date(1).toISOString(),
          message: { role: "user", content: "legacy user text", timestamp: 1 },
        },
        {
          type: "message",
          timestamp: new Date(2).toISOString(),
          message: { role: "user", content: "second old entry", timestamp: 2 },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    );
    const journal = new ConversationJournal(file, "child-session");
    const old = journal.entries()[0];
    assert.ok(old !== undefined, "the older-format journal was indexed before native opening");
    assert.equal(SessionManager.open(file, root).getHeader()?.version, 3);
    await assert.rejects(journal.page(old), /replaced or truncated/);
    assert.throws(() => journal.native.refresh(), /replaced or truncated/);
    const reopened = new ConversationJournal(file, "child-session");
    const current = reopened.entries()[0];
    assert.ok(current !== undefined);
    assert.equal((await reopened.page(current)).message["content"], "legacy user text");
  },
);

nodeTest(
  "historical append cutoff cannot expose a later continuation or override an exact receipt",
  (t) => {
    const { file } = fixture(t);
    const save = (id: string, parentId: string | null, timestamp: number) =>
      fs.appendFileSync(
        file,
        `${JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(timestamp).toISOString(),
          message: { role: "user", content: id },
        })}\n`,
      );
    save("earlier", null, 1);
    save("terminal", "earlier", 2);
    const journal = new ConversationJournal(file, "child-session");
    const fallback = { entryId: undefined, before: 2 };
    assert.equal(journal.historicalLeaf(fallback), "earlier");
    assert.equal(journal.historicalLeaf({ entryId: "terminal", before: 2 }), "terminal");
    save("later", "terminal", 2);
    journal.native.refresh();
    assert.equal(journal.historicalLeaf(fallback), "earlier");
    assert.equal(journal.historicalLeaf({ entryId: "missing", before: 1 }), null);
    assert.deepEqual(
      journal.entries(journal.historicalLeaf(fallback)).map(({ value }) => value.id),
      ["earlier"],
    );
  },
);

nodeTest("live v3 timestamps can advance before appended bytes become visible", async (t) => {
  const { file } = fixture(t);
  append(file, "a", null, { role: "user", content: "first" });
  const journal = new ConversationJournal(file, "child-session");
  const [first] = journal.entries();
  assert.ok(first);
  const next = new Date(fs.statSync(file).mtimeMs + 2000);
  fs.utimesSync(file, next, next);
  assert.equal((await journal.page(first)).message["content"], "first");
  assert.equal(journal.native.refresh(), false);
  append(file, "b", "a", { role: "user", content: "second" });
  assert.equal(journal.native.refresh(), true);
  assert.deepEqual(
    journal.entries().map((record) => record.value.id),
    ["a", "b"],
  );
  assert.equal(journal.native.refresh(), false);
});

nodeTest(
  "selected native conversation indexes only published appends and retains branch ancestry",
  async (t) => {
    const { file } = fixture(t);
    append(file, "a", null, {
      role: "assistant",
      content: [{ type: "text", text: "first\nsecond 雪😀" }],
    });
    const journal = new ConversationJournal(file, "child-session");
    const pending = entry("b", "a", {
      role: "toolResult",
      content: [{ type: "text", text: "published result" }],
    });
    fs.appendFileSync(file, pending.slice(0, -1));
    journal.native.refresh();
    assert.deepEqual(
      journal.entries().map((record) => record.value.id),
      ["a"],
    );
    const [firstEntry] = journal.entries();
    assert.ok(firstEntry !== undefined, "expected the first journal entry");
    assert.deepEqual((await journal.page(firstEntry)).message["content"], [
      { type: "text", text: "first\nsecond 雪😀" },
    ]);
    fs.appendFileSync(file, "\n");
    journal.native.refresh();
    assert.deepEqual(
      journal.entries("b").map((record) => record.value.id),
      ["a", "b"],
    );
    assert.equal(journal.native.refresh(), false, "unchanged index does not replay a publication");
    append(file, "branch", "a", { role: "assistant", content: "other branch" });
    journal.native.refresh();
    assert.deepEqual(
      journal.entries("branch").map((record) => record.value.id),
      ["a", "branch"],
    );
  },
);

nodeTest(
  "large native output is completely reachable in bounded content pages without flattening",
  async (t) => {
    const { file } = fixture(t);
    const text = `START\n${"雪😀\n".repeat(40000)}END`;
    append(file, "large", null, {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call",
      isError: true,
      content: [
        { type: "text", text },
        { type: "image", data: "NOT_TEXT", mimeType: "image/png" },
      ],
    });
    const journal = new ConversationJournal(file, "child-session");
    assert.equal(
      journal.native.indexed,
      false,
      "opening does not synchronously index a large body",
    );
    assert.equal(
      journal.entries().length,
      0,
      "a partially indexed record is not a published message",
    );
    const isIndexed = (): boolean => journal.native.indexed;
    while (!isIndexed()) {
      journal.native.refresh();
    }
    const record = journal.entries()[0];
    assert.ok(record !== undefined, "expected the first journal entry");
    const first = await journal.page(record);
    assert.ok(first.pages > 1);
    const parts: string[] = [];
    for (let index = 0; index < first.pages; index++) {
      const page = await journal.page(record, index);
      assert.equal(page.message["isError"], true);
      const content = page.message["content"];
      assert.ok(Array.isArray(content));
      const block: unknown = content[0];
      assert.ok(isRecord(block) && typeof block["text"] === "string");
      assert.ok(block["text"].length <= 65536);
      assert.equal(
        block["text"].isWellFormed(),
        true,
        "content pages do not split a Unicode scalar",
      );
      parts.push(block["text"]);
      assert.doesNotMatch(JSON.stringify(page), /NOT_TEXT/);
    }
    assert.equal(parts.join(""), text);
    const controller = new AbortController();
    let chunks = 0;
    await assert.rejects(
      journal.native.project(
        record,
        () => true,
        () => {
          chunks++;
          controller.abort();
        },
        controller.signal,
      ),
      { name: "AbortError" },
    );
    assert.ok(chunks > 0, "cancellation occurs after an actual published-body chunk was read");
    assert.equal(
      (await journal.page(record)).message["toolCallId"],
      "call",
      "a cancelled body does not poison the next selected read",
    );
  },
);

nodeTest("hidden thinking does not consume visible message pages", async (t) => {
  const { file } = fixture(t);
  append(file, "reply", null, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hidden".repeat(20000) },
      { type: "text", text: "VISIBLE_REPLY" },
    ],
  });
  const journal = new ConversationJournal(file, "child-session");
  const record = journal.entries()[0];
  assert.ok(record !== undefined, "expected the first journal entry");
  const hidden = await journal.page(record, 0, { hideThinking: true });
  assert.equal(hidden.pages, 1);
  assert.deepEqual(hidden.message["content"], [
    { type: "thinking", thinking: "" },
    { type: "text", text: "VISIBLE_REPLY" },
  ]);
  assert.ok(
    (await journal.page(record)).pages > 1,
    "thinking remains reachable when native visibility allows it",
  );
});

nodeTest(
  "selected conversation refuses foreign and symlink journals and detects replacement before reading a body",
  async (t) => {
    const { file } = fixture(t);
    append(file, "old", null, { role: "assistant", content: "old child" });
    assert.throws(() => new ConversationJournal(file, "another-child"), /identity does not match/);
    const journal = new ConversationJournal(file, "child-session");
    const [old] = journal.entries();
    assert.ok(old !== undefined, "expected the original journal entry");
    fs.renameSync(file, `${file}.old`);
    fs.copyFileSync(`${file}.old`, file);
    await assert.rejects(journal.page(old), /replaced or truncated/);
    assert.throws(() => journal.native.refresh(), /replaced or truncated/);
    fs.unlinkSync(file);
    fs.symlinkSync(`${file}.old`, file);
    assert.throws(() => new ConversationJournal(file, "child-session"), /regular file/);
  },
);

nodeTest(
  "published tool-call arguments and error messages hydrate without projection loss",
  async (t) => {
    const { file } = fixture(t);
    const edits = Array.from({ length: 40 }, (_, index) => ({
      oldText: `old-${index}`,
      newText: `new-${index}-${"x".repeat(200)}`,
      nested: { index, keep: true },
    }));
    append(file, "call-entry", null, {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "edit-call",
          name: "edit",
          arguments: { path: "src/example.ts", edits },
        },
      ],
    });
    append(file, "result-entry", "call-entry", {
      role: "toolResult",
      toolName: "edit",
      toolCallId: "edit-call",
      content: [{ type: "text", text: "done" }],
      errorMessage: `full failure ${"y".repeat(5000)}`,
      isError: true,
    });
    const journal = new ConversationJournal(file, "child-session");
    const [callEntry, resultEntry] = journal.entries();
    assert.ok(callEntry !== undefined && resultEntry !== undefined);
    assert.deepEqual(
      recordAt(recordAt(callEntry.value, "message")?.["content"], 0)?.["arguments"],
      { path: "src/example.ts" },
      "the index retains the target without keeping the edits",
    );
    const page = await journal.page(callEntry);
    const content = page.message["content"];
    assert.ok(Array.isArray(content));
    assert.deepEqual(content[0], {
      type: "toolCall",
      id: "edit-call",
      name: "edit",
      arguments: { path: "src/example.ts", edits },
    });
    assert.deepEqual((await journal.call("edit-call", resultEntry.value.id))?.["arguments"], {
      path: "src/example.ts",
      edits,
    });
    assert.equal(
      (await journal.page(resultEntry)).message["errorMessage"],
      `full failure ${"y".repeat(5000)}`,
    );
  },
);

nodeTest("plainText truncates by code point without leaving lone surrogates", () => {
  for (const [input, limit, expected] of [
    ["a😀b", 2, "a😀"],
    ["ab😀c", 2, "ab"],
    ["a😀b", 1, "a"],
    ["😀x", 1, "😀"],
    [`😀${"a".repeat(510)}😀tail`, 512, `😀${"a".repeat(510)}😀`],
  ] as const) {
    const actual = plainText(input, limit);
    assert.equal(actual, expected);
    assert.equal(actual.isWellFormed(), true);
  }
  const many = plainText(`😀雪${"ab".repeat(400)}`, 512);
  assert.equal(many.isWellFormed(), true);
  assert.equal(Array.from(many).length, 512);
});

nodeTest("live and saved tool previews use the same bounded single-line target", (t) => {
  const { file } = fixture(t);
  const args = {
    path: "\r\n\t",
    command: `${" ".repeat(300)}printf \x1b[31mred\x1b[0m\t雪\u2028${"😀".repeat(1_800)}HIDDEN_TAIL`,
    content: "not a preview field",
  };
  append(file, "call", null, {
    role: "assistant",
    content: [{ type: "toolCall", id: "bash-1", name: "bash", arguments: args }],
  });
  append(file, "result", "call", { role: "toolResult", toolCallId: "bash-1" });
  const journal = new ConversationJournal(file, "child-session");
  const call = journal.entries()[0];
  const argument = recordAt(recordAt(call?.value, "message")?.["content"], 0)?.["arguments"];
  assert.ok(isRecord(argument) && typeof argument["command"] === "string");
  assert.ok(argument["command"].length <= 2050 && argument["command"].length < args.command.length);
  assert.equal(argument["content"], undefined);
  const result = journal.native.byId.get("result");
  assert.ok(result);
  const saved = savedToolActivity(result, journal)?.target;
  assert.ok(saved?.kind === "text");
  assert.match(saved.text, /^printf red 雪 (?:😀)+…$/u);
  assert.deepEqual(toolTarget(args), saved);
  assert.deepEqual(toolTarget({ query: ["nested"], pattern: "needle", description: "fallback" }), {
    kind: "text",
    text: "needle",
  });
  assert.equal(toolTarget({ content: "not a preview field" }), undefined);
});

nodeTest(
  "parallel native tool results resolve their own targets from indexed ancestry without a file read",
  async (t) => {
    const { root, file } = fixture(t);
    const manager = SessionManager.open(file, root);
    const start = manager.appendMessage({
      role: "user",
      content: "Read the files",
      timestamp: 1,
    });
    const directory = "nested-project/".repeat(25);
    const args = [
      { path: "import.csv" },
      { path: "release-checklist.txt" },
      { path: "import.csv", offset: 2, limit: 3 },
      { path: `${directory}data.csv`, offset: `${" ".repeat(40)}2`, limit: 3 },
      { path: `${directory}checklist.txt`, offset: `${" ".repeat(40)}2`, limit: 3 },
      { path: "no-false-range.csv", offset: `2${" ".repeat(2050)}invalid`, limit: 3 },
    ];
    const calls = args.map((arguments_, index) =>
      fauxToolCall("read", arguments_, { id: `read-${index}` }),
    );
    const assistant = manager.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
    const publishResult = (id: string) =>
      manager.appendMessage({
        role: "toolResult",
        toolName: "read",
        toolCallId: id,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 2,
      });
    const results = calls.map(({ id }, index) => {
      if (index === 1) {
        manager.appendModelChange("faux", "other");
      }
      return publishResult(id);
    });
    manager.branch(start);
    manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("read", { path: "src/alternate.ts" }, { id: "read-0" }), {
        stopReason: "toolUse",
      }),
    );
    const alternate = publishResult("read-0");
    const journal = new ConversationJournal(file, "child-session");
    const target = (id: string) => {
      const result = journal.native.byId.get(id);
      assert.ok(result);
      return savedToolActivity(result, journal)?.target;
    };
    const hiddenFile = `${file}.hidden`;
    fs.renameSync(file, hiddenFile);
    try {
      assert.equal(journal.callPreview("read-0", "missing-id"), undefined);
      assert.equal(journal.callPreview("read-0", assistant), undefined);
      assert.equal(journal.callPreview("read-1", alternate), undefined);
      assert.deepEqual(target(alternate), {
        kind: "path",
        text: "src/alternate.ts",
        leaf: "alternate.ts",
        range: "",
      });
      const leavesAndRanges = [
        ["import.csv", ""],
        ["release-checklist.txt", ""],
        ["import.csv", ":2-4"],
        ["data.csv", ":2-4"],
        ["checklist.txt", ":2-4"],
        ["no-false-range.csv", ""],
      ];
      const targets = leavesAndRanges.map(([leaf, range], index) => ({
        kind: "path",
        text: args[index]?.path,
        leaf,
        range,
      }));
      assert.deepEqual(results.map(target), targets);
      assert.deepEqual(
        args.map((arguments_) => toolTarget(arguments_, "read")),
        targets,
      );
      await assert.rejects(journal.call("read-0", alternate), { code: "ENOENT" });
    } finally {
      fs.renameSync(hiddenFile, file);
    }
    assert.deepEqual((await journal.call("read-0", alternate))?.["arguments"], {
      path: "src/alternate.ts",
    });
  },
);

nodeTest(
  "native read ranges use the available line bounds without attributing them to other tools",
  () => {
    const file = { kind: "path", text: "file", leaf: "file" };
    assert.deepEqual(toolTarget({ path: "file", offset: 7 }, "read"), { ...file, range: ":7" });
    assert.deepEqual(toolTarget({ path: "file", limit: "3", offset: null }, "read"), {
      ...file,
      range: ":1-3",
    });
    assert.deepEqual(toolTarget({ path: "file", offset: [], limit: 3 }, "read"), {
      ...file,
      range: "",
    });
    assert.deepEqual(toolTarget({ path: "file", offset: 2, limit: 3 }, "search"), {
      ...file,
      range: "",
    });
    const offset = `${" ".repeat(40)}2`;
    assert.deepEqual(toolTarget({ path: "file", offset, limit: 3 }, "read"), {
      ...file,
      range: formatReadLineRange(offset, 3),
    });
    const longLeaf = "😀".repeat(160);
    assert.deepEqual(toolTarget({ path: longLeaf, offset: 2, limit: 3 }, "read"), {
      kind: "path",
      text: longLeaf,
      leaf: longLeaf,
      range: ":2-4",
    });
  },
);

nodeTest(
  "TextPage slices multi-page surrogate pairs and unpaired surrogates accurately",
  async (t) => {
    const { file } = fixture(t);
    const pageSize = 32 * 1024;
    const body = `${"a".repeat(pageSize - 2)}😀雪${"b".repeat(pageSize - 3)}\uD800x😀tail`;
    append(file, "big", null, {
      role: "assistant",
      content: [{ type: "text", text: body }],
    });
    const expectedPoints = Array.from(body);
    const expectedPages = Math.ceil(expectedPoints.length / pageSize);
    const journal = new ConversationJournal(file, "child-session");
    const [record] = journal.entries();
    assert.ok(record !== undefined);

    const collected: string[] = [];
    for (let pageIndex = 0; pageIndex < expectedPages; pageIndex += 1) {
      const page = await journal.page(record, pageIndex);
      assert.equal(page.pages, expectedPages);
      const content = page.message["content"];
      assert.ok(Array.isArray(content));
      const block: unknown = content[0];
      assert.ok(isRecord(block) && typeof block["text"] === "string");
      assert.equal(
        block["text"],
        expectedPoints.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize).join(""),
      );
      collected.push(block["text"]);
    }
    assert.equal(collected.join(""), body);
    assert.equal((collected[0] ?? "").isWellFormed(), true);
  },
);

nodeTest(
  "a verified continuation prefix stops indexing before later attempts despite clock skew",
  (t) => {
    const { file } = fixture(t);
    const publish = (id: string, parentId: string | null, at: number, content: string) =>
      fs.appendFileSync(
        file,
        `${JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(at).toISOString(),
          message: { role: "user", content },
        })}\n`,
      );
    publish("original", null, 10, "original context");
    const prefix = captureJournalPrefix(file);
    assert.ok(prefix);
    publish("continued", "original", 1, "later content".repeat(170_000));
    const end = { entryId: undefined, before: 5, prefix };
    const historical = new ConversationJournal(file, "child-session", end);
    assert.equal(historical.native.indexed, true, "a cold historical view stops at the fence");
    assert.equal(historical.native.records.length, 2);
    assert.equal(
      historical.historicalLeaf(end),
      "original",
      "the byte boundary beats skewed clocks",
    );

    const latest = new ConversationJournal(file, "child-session");
    while (!latest.native.indexed) {
      latest.native.refresh();
    }
    assert.equal(latest.entries().at(-1)?.value.id, "continued", "latest history remains complete");
    latest.native.limitTo(prefix);
    latest.native.refresh();
    assert.equal(
      latest.historicalLeaf(end),
      "original",
      "an already-warm reader also cuts its suffix",
    );

    const overwrite = () => {
      fs.writeFileSync(
        file,
        `${JSON.stringify({ type: "session", id: "child-session", version: 3 })}\n`,
      );
      publish("rewritten", null, 1, "replacement".repeat(200));
    };
    overwrite();
    assert.equal(fs.statSync(file, { bigint: true }).ino.toString(), prefix.ino);
    const truncated = new ConversationJournal(file, "child-session", end);
    assert.equal(
      truncated.native.prefixEnd,
      undefined,
      "a regrown inode must match the original tail",
    );
    assert.equal(truncated.historicalLeaf(end), "rewritten");

    fs.renameSync(file, path.join(path.dirname(file), "replaced.jsonl"));
    overwrite();
    const rotated = new ConversationJournal(file, "child-session", end);
    assert.equal(rotated.native.prefixEnd, undefined, "a rotated inode cannot inherit a cutoff");
    assert.equal(rotated.historicalLeaf(end), "rewritten");
  },
);
