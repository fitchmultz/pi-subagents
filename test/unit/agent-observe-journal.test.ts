import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { ConversationJournal, plainText } from "../../src/agent/journal-tail.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "observe-journal-"));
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

nodeTest(
  "native migration invalidates older journal offsets before refresh or projection",
  async () => {
    const { root, file } = fixture();
    try {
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
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest("live v3 timestamps can advance before appended bytes become visible", async () => {
  const { root, file } = fixture();
  try {
    fs.appendFileSync(file, entry("a", null, { role: "user", content: "first" }));
    const journal = new ConversationJournal(file, "child-session");
    const [first] = journal.entries();
    assert.ok(first);
    const next = new Date(fs.statSync(file).mtimeMs + 2000);
    fs.utimesSync(file, next, next);
    assert.equal((await journal.page(first)).message["content"], "first");
    assert.equal(journal.native.refresh(), false);
    fs.appendFileSync(file, entry("b", "a", { role: "user", content: "second" }));
    assert.equal(journal.native.refresh(), true);
    assert.deepEqual(
      journal.entries().map((record) => record.value.id),
      ["a", "b"],
    );
    assert.equal(journal.native.refresh(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "selected native conversation indexes only published appends and retains branch ancestry",
  async () => {
    const { root, file } = fixture();
    try {
      fs.appendFileSync(
        file,
        entry("a", null, {
          role: "assistant",
          content: [{ type: "text", text: "first\nsecond 雪😀" }],
        }),
      );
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
      assert.equal(
        journal.native.refresh(),
        false,
        "unchanged index does not replay a publication",
      );
      fs.appendFileSync(file, entry("branch", "a", { role: "assistant", content: "other branch" }));
      journal.native.refresh();
      assert.deepEqual(
        journal.entries("branch").map((record) => record.value.id),
        ["a", "branch"],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "large native output is completely reachable in bounded content pages without flattening",
  async () => {
    const { root, file } = fixture();
    const text = `START\n${"雪😀\n".repeat(40000)}END`;
    try {
      fs.appendFileSync(
        file,
        entry("large", null, {
          role: "toolResult",
          toolName: "read",
          toolCallId: "call",
          isError: true,
          content: [
            { type: "text", text },
            { type: "image", data: "NOT_TEXT", mimeType: "image/png" },
          ],
        }),
      );
      const journal = new ConversationJournal(file, "child-session");
      const indexedOnOpen = journal.native.indexed;
      assert.equal(indexedOnOpen, false, "opening does not synchronously index a large body");
      assert.equal(
        journal.entries().length,
        0,
        "a partially indexed record is not a published message",
      );
      while (!journal.native.indexed) {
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
        assert.ok(
          typeof block === "object" &&
            block !== null &&
            "text" in block &&
            typeof block.text === "string",
        );
        assert.ok(block.text.length <= 65536);
        assert.equal(
          block.text.isWellFormed(),
          true,
          "content pages do not split a Unicode scalar",
        );
        parts.push(block.text);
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
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest("hidden thinking does not consume visible message pages", async () => {
  const { root, file } = fixture();
  try {
    fs.appendFileSync(
      file,
      entry("reply", null, {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden".repeat(20000) },
          { type: "text", text: "VISIBLE_REPLY" },
        ],
      }),
    );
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "selected conversation refuses foreign and symlink journals and detects replacement before reading a body",
  async () => {
    const { root, file } = fixture();
    try {
      fs.appendFileSync(file, entry("old", null, { role: "assistant", content: "old child" }));
      assert.throws(
        () => new ConversationJournal(file, "another-child"),
        /identity does not match/,
      );
      const journal = new ConversationJournal(file, "child-session");
      const [old] = journal.entries();
      assert.ok(old !== undefined, "expected the original journal entry");
      fs.renameSync(file, file + ".old");
      fs.copyFileSync(file + ".old", file);
      await assert.rejects(journal.page(old), /replaced or truncated/);
      assert.throws(() => journal.native.refresh(), /replaced or truncated/);
      fs.unlinkSync(file);
      fs.symlinkSync(file + ".old", file);
      assert.throws(() => new ConversationJournal(file, "child-session"), /regular file/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "published tool-call arguments and error messages hydrate without projection loss",
  async () => {
    const { root, file } = fixture();
    try {
      const edits = Array.from({ length: 40 }, (_, index) => ({
        oldText: `old-${index}`,
        newText: `new-${index}-${"x".repeat(200)}`,
        nested: { index, keep: true },
      }));
      fs.appendFileSync(
        file,
        entry("call-entry", null, {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "edit-call",
              name: "edit",
              arguments: { path: "src/example.ts", edits },
            },
          ],
        }),
      );
      fs.appendFileSync(
        file,
        entry("result-entry", "call-entry", {
          role: "toolResult",
          toolName: "edit",
          toolCallId: "edit-call",
          content: [{ type: "text", text: "done" }],
          errorMessage: `full failure ${"y".repeat(5000)}`,
          isError: true,
        }),
      );
      const journal = new ConversationJournal(file, "child-session");
      const [callEntry, resultEntry] = journal.entries();
      assert.ok(callEntry !== undefined && resultEntry !== undefined);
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
      const resultPage = await journal.page(resultEntry);
      assert.equal(resultPage.message["errorMessage"], `full failure ${"y".repeat(5000)}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest("plainText truncates by code point without leaving lone surrogates", () => {
  assert.equal(plainText("a😀b", 2), "a😀");
  assert.equal(plainText("ab😀c", 2), "ab");
  assert.equal(plainText("a😀b", 1), "a");
  assert.equal(plainText("😀x", 1), "😀");
  const mixed = `😀${"a".repeat(510)}😀tail`;
  const bounded = plainText(mixed, 512);
  assert.equal(bounded.isWellFormed(), true);
  assert.equal(Array.from(bounded).length, 512);
  assert.equal(bounded, `😀${"a".repeat(510)}😀`);
  const many = plainText(`😀雪${"ab".repeat(400)}`, 512);
  assert.equal(many.isWellFormed(), true);
  assert.equal(Array.from(many).length, 512);
});

nodeTest(
  "ConversationJournal.call returns undefined for missing or first result ids without scanning prior calls",
  async () => {
    const { root, file } = fixture();
    try {
      fs.appendFileSync(
        file,
        entry("call-1", null, {
          role: "assistant",
          content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a" } }],
        }),
      );
      fs.appendFileSync(
        file,
        entry("res-1", "call-1", {
          role: "toolResult",
          toolName: "read",
          toolCallId: "tool-1",
          content: [{ type: "text", text: "ok" }],
        }),
      );
      fs.appendFileSync(
        file,
        entry("tail", "res-1", {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
        }),
      );
      const journal = new ConversationJournal(file, "child-session");
      journal.entries();
      assert.equal(await journal.call("tool-1", "missing-id"), undefined);
      assert.equal(await journal.call("tool-1", "call-1"), undefined);
      assert.deepEqual((await journal.call("tool-1", "res-1"))?.["arguments"], { path: "a" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "TextPage slices multi-page surrogate pairs and unpaired surrogates accurately without Array.from",
  async (t) => {
    const { root, file } = fixture();
    try {
      const pageSize = 32 * 1024;
      const body = `${"a".repeat(pageSize - 2)}😀雪${"b".repeat(pageSize - 3)}\uD800x😀tail`;
      fs.appendFileSync(
        file,
        entry("big", null, {
          role: "assistant",
          content: [{ type: "text", text: body }],
        }),
      );
      const expectedPoints = Array.from(body);
      const expectedPages = Math.ceil(expectedPoints.length / pageSize);
      const journal = new ConversationJournal(file, "child-session");
      const [record] = journal.entries();
      assert.ok(record !== undefined);

      const arrayFrom = t.mock.method(Array, "from");
      const collected: string[] = [];
      for (let pageIndex = 0; pageIndex < expectedPages; pageIndex += 1) {
        const page = await journal.page(record, pageIndex);
        assert.equal(page.pages, expectedPages);
        const content = page.message["content"];
        assert.ok(Array.isArray(content));
        const block: unknown = content[0];
        assert.ok(isRecord(block));
        assert.equal(typeof block["text"], "string");
        assert.equal(
          block["text"],
          expectedPoints.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize).join(""),
        );
        collected.push(block["text"]);
      }
      assert.equal(arrayFrom.mock.callCount(), 0, "TextPage.take must not allocate via Array.from");
      assert.equal(collected.join(""), body);
      assert.equal((collected[0] ?? "").isWellFormed(), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
