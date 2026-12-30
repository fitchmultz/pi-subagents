import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test as nodeTest, type TestContext } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { record as asRecord } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { readJsonProjection, scanJournal } from "../../src/shared/journal-frames.ts";
import { nativeProjection } from "../../src/shared/journal-projections.ts";
import { JsonProjection } from "../../src/shared/json-projection.ts";
import { readLinuxProcess } from "../../src/shared/linux-process.ts";
import { messageTextSpan } from "../../src/shared/message-text.ts";
import { NativeJournal } from "../../src/shared/native-journal.ts";
import { readOutputPage } from "../../src/shared/output-page.ts";
import {
  attachChildProcessLifecycle,
  isChildTreeAlive,
  trySignalChildTree,
} from "../../src/shared/post-exit-stdio-guard.ts";
import { createTuiActions } from "../../src/shared/tui-action-factory.ts";
import { recordAt } from "../../src/shared/unknown.ts";

function fixture(t: TestContext): string {
  const dir = fs.mkdtempDisposableSync(join(tmpdir(), "pi-shared-"));
  t.after(() => dir.remove());
  return dir.path;
}

function restoreFs(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

nodeTest(
  "JSON projection reuses one path stack and restores sibling paths after skipped subtrees",
  () => {
    const seen = new Set<readonly (string | number)[]>();
    const observed: [string, string][] = [];
    const parser = new JsonProjection(
      (path) => {
        seen.add(path);
        return path.at(-1) !== "skip";
      },
      (path, chunk) => {
        seen.add(path);
        observed.push([path.join("/"), chunk]);
      },
      (path) => {
        seen.add(path);
        return Infinity;
      },
    );
    const depth = 1024;
    parser.write(`{"deep":${"[".repeat(depth)}"inside"${"]".repeat(depth)},`);
    parser.write('"skip":[[["ignored"]]],"sibling":["first",12,true,{"text":"last"}]}');
    const result = asRecord(parser.finish());
    assert.equal(Object.hasOwn(result, "skip"), false);
    assert.deepEqual(result["sibling"], ["first", 12, true, { text: "last" }]);
    assert.deepEqual(observed, [
      [`deep${"/0".repeat(depth)}`, "inside"],
      ["skip/0/0/0", "ignored"],
      ["sibling/0", "first"],
      ["sibling/3/text", "last"],
    ]);
    assert.equal(seen.size, 1);
  },
);

nodeTest("positive projection caps retain complete numbers across chunks", () => {
  const parser = new JsonProjection((path) => {
    if (path[0] === "negative") {
      return -1;
    }
    return path[0] === "nan" ? Number.NaN : 1;
  });
  for (const chunk of ['{"number":-', "12.7e", '+2,"negative":4,"nan":5,"str":"abcdef"}']) {
    parser.write(chunk);
  }
  assert.deepEqual(parser.finish(), { number: -1270, str: "a" });
});

nodeTest("string limits never split a surrogate pair or refill the discarded boundary", () => {
  for (const chunks of [
    ['{"text":"a😀rest","lone":"a\\ud83d!"}'],
    ['{"text":"a\\ud83d', "\\ude00", 'rest","lone":"a\\ud83d', '!"}'],
    ['{"text":"a\ud83d', '\ude00rest","lone":"a\\ud83d', '!"}'],
  ]) {
    const parser = new JsonProjection((path) => (path.length === 0 ? true : 2));
    for (const chunk of chunks) {
      parser.write(chunk);
    }
    assert.deepEqual(parser.finish(), { text: "a", lone: "a\ud83d" });
  }
  const parser = new JsonProjection(() => 1);
  parser.write('"😀"');
  assert.equal(parser.finish(), "");
});

nodeTest(
  "output paging stops at a bisected valid prefix and advances one byte when malformed",
  (t) => {
    const file = join(fixture(t), "output");
    fs.writeFileSync(file, "😀a");
    assert.deepEqual(readOutputPage(file, { offset: 0, length: 1, endOffset: 3 }), {
      text: "",
      offset: 0,
      size: 5,
      endOffset: 0,
      truncated: false,
    });
    fs.writeFileSync(file, Buffer.from([0xf0, 0x9f, 0x61, 0x62, 0x63]));
    for (const endOffset of [3, 5]) {
      const page = readOutputPage(file, { offset: 0, length: 1, endOffset });
      assert.equal(page.text, "\ufffd");
      assert.equal(page.nextOffset, 1);
    }
  },
);

nodeTest("truncation between output stat and read fails rather than repeating a cursor", (t) => {
  const file = join(fixture(t), "output");
  fs.writeFileSync(file, "data");
  const stat = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (fd: number) => {
    const before = stat(fd);
    fs.truncateSync(file, 0);
    return before;
  });
  restoreFs(t);
  assert.throws(() => readOutputPage(file), /Output truncated while reading/u);
});

nodeTest("scanJournal rejects invalid start offsets before attempting any read", (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, "{}\n");
  for (const start of [Number.NaN, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () =>
        scanJournal(
          file,
          () => true,
          () => assert.fail("invalid offset"),
          { start },
        ),
      {
        name: "RangeError",
        message: "Journal start offset must be a non-negative safe integer.",
      },
    );
  }
});

nodeTest("owner JSON reads wrap malformed input and preserve the cause of read faults", (t) => {
  const dir = fixture(t);
  const file = join(dir, "owner");
  fs.writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.throws(() => readJsonProjection(file), SyntaxError);
  assert.throws(() => readJsonProjection(file, () => true), SyntaxError);
  fs.writeFileSync(file, "{}");
  const error = Object.assign(new Error("Disk read failed"), { code: "EIO" });
  const read = t.mock.method(fs, "readSync", () => {
    throw error;
  });
  restoreFs(t);
  assert.throws(
    () => readJsonProjection(file),
    (caught) => caught instanceof SyntaxError && caught.cause === error,
  );
  read.mock.mockImplementation(() => 0);
  assert.throws(() => readJsonProjection(file), {
    name: "SyntaxError",
    message: /JSON file truncated while reading/u,
  });
});

nodeTest("first-record inspection does not skip a corrupt header to use a later record", (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, " \n{bad}\n{}\n");
  assert.equal(
    scanJournal(
      file,
      () => true,
      () => assert.fail("not the first record"),
      {
        firstRecordOnly: true,
        policy: "inspect",
      },
    ),
    Buffer.byteLength(" \n{bad}\n"),
  );
});

nodeTest(
  "native previews omit nested data under scalar fields but retain supported structured fields",
  () => {
    const source = {
      type: "custom_message",
      summary: { huge: { hidden: 1 } },
      cwd: { huge: ["hidden"] },
      details: { bodyText: { huge: ["hidden"] }, message: "shown", from: "worker" },
      usage: { cost: { total: 0.004 } },
      content: [
        { type: "text", text: "custom text" },
        { type: "image", data: "image data" },
      ],
      message: {
        errorMessage: { huge: { hidden: 1 } },
        usage: { cost: { total: 1.25 } },
        content: [{ text: { huge: ["hidden"] } }, { arguments: { deep: [true, 1234] } }],
      },
    };
    const parser = new JsonProjection(nativeProjection);
    parser.write(JSON.stringify(source));
    assert.deepEqual(parser.finish(), {
      type: source.type,
      summary: {},
      cwd: {},
      details: { bodyText: {}, message: "shown", from: "worker" },
      usage: source.usage,
      content: source.content,
      message: {
        errorMessage: {},
        usage: source.message.usage,
        content: [{ text: {} }, source.message.content[1]],
      },
    });
  },
);

const header = '{"type":"session","id":"s","version":3}\n';
const entry = '{"type":"model_change","id":"m","provider":"first","modelId":"model"}';

nodeTest("native refresh atomically rejects malformed appends and latches frame failures", (t) => {
  const file = join(fixture(t), "journal");
  for (const suffix of ["{bad}\n", '{"type":"message"}', "{}\n"]) {
    fs.writeFileSync(file, header);
    const journal = new NativeJournal(file, "strict", true);
    const stamp = journal.stamp;
    fs.appendFileSync(file, `${entry}\n${suffix}`);
    let failure: unknown;
    assert.throws(
      () => journal.refresh(),
      (caught: unknown) => {
        failure = caught;
        return caught instanceof SyntaxError;
      },
    );
    assert.equal(journal.end, Buffer.byteLength(header));
    assert.equal(journal.indexed, true);
    assert.equal(journal.stamp, stamp);
    assert.deepEqual(
      journal.records.map((record) => record.value.id),
      ["s"],
    );
    assert.deepEqual([...journal.byId.keys()], ["s"]);
    assert.throws(
      () => journal.refresh(),
      (caught) => caught === failure,
    );
  }
});

for (const failure of ["truncation", "I/O error"] as const) {
  nodeTest(`native refresh rolls back and latches a second-chunk ${failure}`, (t) => {
    const file = join(fixture(t), "journal");
    fs.writeFileSync(file, header);
    const journal = new NativeJournal(file, "live");
    const { end, stamp } = journal;
    const large = JSON.stringify({ type: "custom", id: "large", data: "x".repeat(70 * 1024) });
    const appended = `${entry}\n${large}\n`;
    fs.appendFileSync(file, appended);
    const ioError = Object.assign(new Error("Journal read failed"), { code: "EIO" });
    const read = fs.readSync;
    const chunkSize = 64 * 1024;
    const reads = t.mock.method(
      fs,
      "readSync",
      (fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
        if (position === end + chunkSize && failure === "I/O error") {
          throw ioError;
        }
        const count = read(fd, bytes, offset, length, position);
        if (position === end && failure === "truncation") {
          fs.truncateSync(file, position + count);
        }
        return count;
      },
    );
    restoreFs(t);
    let firstError: unknown;
    assert.throws(
      () => journal.refresh(),
      (caught: unknown) => {
        firstError = caught;
        if (failure === "I/O error") {
          return caught === ioError;
        }
        return caught instanceof Error && caught.message === "Journal truncated while reading";
      },
    );
    assert.deepEqual(
      reads.mock.calls.map((call) => call.arguments[4]),
      [end, end + chunkSize],
    );
    assert.equal(journal.end, end);
    assert.equal(journal.stamp, stamp);
    assert.equal(journal.indexed, true);
    assert.deepEqual(
      journal.records.map((record) => record.value.id),
      ["s"],
    );
    assert.deepEqual([...journal.byId.keys()], ["s"]);

    fs.writeFileSync(file, header + appended);
    assert.throws(
      () => journal.refresh(),
      (caught) => caught === firstError,
    );
    assert.equal(reads.mock.callCount(), 2);
  });
}

nodeTest("native refresh can retry a read failure before any frame was consumed", (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, header);
  const journal = new NativeJournal(file, "live");
  fs.appendFileSync(file, `${entry}\n`);
  const ioError = Object.assign(new Error("Journal read failed"), { code: "EIO" });
  const read = t.mock.method(fs, "readSync", () => {
    throw ioError;
  });
  restoreFs(t);
  assert.throws(
    () => journal.refresh(),
    (caught) => caught === ioError,
  );
  assert.equal(journal.indexed, true);
  read.mock.restore();
  syncBuiltinESMExports();
  assert.equal(journal.refresh(), true);
  assert.deepEqual([...journal.byId.keys()], ["s", "m"]);
});

nodeTest("native projects validate record offsets before opening a stream", async (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, header + entry);
  const journal = new NativeJournal(file, "inspect", false);
  const record = journal.byId.get("m");
  assert.ok(record);
  for (const offsets of [
    { start: -1, end: record.end },
    { start: record.start, end: record.start },
    { start: record.start + 0.5, end: record.end },
    { start: record.start, end: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(
      journal.project({ ...record, ...offsets }, () => true),
      RangeError,
    );
  }
});

nodeTest("native projects inherit inspect policy for final records without LF", async (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, header + entry);
  const journal = new NativeJournal(file, "inspect", false);
  const record = journal.byId.get("m");
  assert.ok(record);
  assert.deepEqual(await journal.project(record, () => true), JSON.parse(entry));
});

nodeTest(
  "native projects reject a same-size edit during reading and allow a v3 append",
  async (t) => {
    const file = join(fixture(t), "journal");
    for (const append of [true, false]) {
      fs.writeFileSync(file, `${header}${entry}\n`);
      const journal = new NativeJournal(file, "live");
      const record = journal.byId.get("m");
      assert.ok(record);
      const project = journal.project(
        record,
        () => true,
        (_path, text) => {
          if (text !== "first") {
            return;
          }
          if (append) {
            fs.appendFileSync(file, '{"type":"custom","id":"later"}\n');
          } else {
            fs.writeFileSync(file, `${header}${entry.replace("first", "other")}\n`);
            fs.utimesSync(file, 100, 100);
          }
        },
      );
      if (append) {
        assert.deepEqual(await project, JSON.parse(entry));
      } else {
        await assert.rejects(project, /changed|replaced|truncated/u);
      }
    }
  },
);

nodeTest("native projects wait for descriptor closure even after a parse failure", async (t) => {
  const file = join(fixture(t), "journal");
  fs.writeFileSync(file, `${header}${entry}\n`);
  const journal = new NativeJournal(file, "live");
  const record = journal.byId.get("m");
  assert.ok(record);
  const close = fs.close;
  const closeStarted = Promise.withResolvers<undefined>();
  let finishClose: () => void = () => assert.fail("descriptor close never started");
  t.mock.method(fs, "close", (fd: number, done: (error: NodeJS.ErrnoException | null) => void) => {
    close(fd, (error) => {
      finishClose = () => done(error);
      closeStarted.resolve(undefined);
    });
  });
  restoreFs(t);
  const project = journal.project(record, () => {
    throw new Error("invalid projection");
  });
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  void project.then(markSettled, markSettled);
  try {
    await closeStarted.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(settled, false);
  } finally {
    finishClose();
    await assert.rejects(project, /invalid projection/u);
  }
});

nodeTest("child stdio stays paused until a caller listens or the child exits", () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new ChildProcess(), {
    stdout,
    stderr,
    kill: () => false,
  });
  attachChildProcessLifecycle(child);
  try {
    assert.equal(stdout.readableFlowing, null);
    assert.equal(stderr.readableFlowing, null);
    stdout.resume();
    assert.equal(stdout.readableFlowing, true);
    child.emit("exit", 0, null);
    assert.equal(stdout.listenerCount("data"), 1);
    assert.equal(stderr.listenerCount("data"), 1);
  } finally {
    child.emit("close", 0, null);
    stdout.destroy();
    stderr.destroy();
  }
});

nodeTest("terminate cannot resignal a child between exit and close", (t) => {
  const kill = t.mock.fn((_signal?: number | NodeJS.Signals) => true);
  const child = Object.assign(new ChildProcess(), { stdout: null, stderr: null, kill });
  const lifecycle = attachChildProcessLifecycle(child);
  try {
    child.emit("exit", 0, null);
    lifecycle.terminate();
    assert.deepEqual(
      kill.mock.calls.map((call) => call.arguments),
      [["SIGKILL"]],
    );
    assert.equal(lifecycle.stopping, false);
  } finally {
    child.emit("close", 0, null);
  }
});

nodeTest("exited children with no remaining pipes clean up without arming drain timers", (t) => {
  const stderr = new PassThrough();
  stderr.destroy();
  const child = Object.assign(new ChildProcess(), { stdout: null, stderr, kill: () => false });
  const guardTimers = t.mock.method(globalThis, "setTimeout");
  attachChildProcessLifecycle(child);
  try {
    child.emit("exit", 0, null);
    assert.equal(guardTimers.mock.callCount(), 0);
    assert.equal(stderr.listenerCount("end"), 0);
  } finally {
    child.emit("close", 0, null);
  }
});

nodeTest("invalid child PIDs never reach process group signaling", (t) => {
  const kill = t.mock.method(process, "kill", () => assert.fail("invalid process group"));
  for (const pid of [-1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const child = { pid, kill: () => false };
    assert.equal(isChildTreeAlive(child), false);
    assert.equal(trySignalChildTree(child, "SIGTERM"), false);
  }
  assert.equal(kill.mock.callCount(), 0);
});

nodeTest("recordAt only reads own record properties and own array elements", () => {
  const own = { own: true };
  const object: unknown = Object.assign(Object.create({ inherited: {} }), { own });
  assert.equal(recordAt(object, "own"), own);
  assert.equal(recordAt(object, "inherited"), undefined);
  assert.equal(recordAt(object, "__proto__"), undefined);
  const array = [own];
  Object.setPrototypeOf(array, { 1: {} });
  assert.equal(recordAt(array, 0), own);
  assert.equal(recordAt(array, 1), undefined);
});

nodeTest("Linux proc stat rejects missing or malformed separators and process groups", (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const pid = 1234;
  let stat = "";
  const buildStat = (separator: string, group: string) =>
    `${pid} (name with newline\n${separator}S 1 ${group} ${"0 ".repeat(16)}789`;
  const dir = fixture(t);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", () => open(dir, "r"));
  t.mock.method(fs, "readFileSync", (path: string) => {
    if (path === "/proc/self/status") {
      return `NStgid:\t${process.pid}\n`;
    }
    if (path.endsWith("/status")) {
      return `Tgid:\t${pid}\nPid:\t${pid}\n`;
    }
    return path.endsWith("/stat") ? stat : "01234567-89ab-cdef-0123-456789abcdef\n";
  });
  t.mock.method(fs, "readlinkSync", (path: string) =>
    path.endsWith("/time") ? "time:[1234]" : "pid:[5678]",
  );
  restoreFs(t);
  stat = buildStat(") ", "0");
  assert.equal(readLinuxProcess(pid)?.pgid, 0);
  stat = `${pid} (name 0 ${"0 ".repeat(16)}789`;
  assert.equal(readLinuxProcess(pid), undefined);
  for (const [separator, group] of [
    [")\t", "0"],
    [") ", "-1"],
    [") ", "1e2"],
    [") ", ""],
  ] as const) {
    stat = buildStat(separator, group);
    assert.equal(readLinuxProcess(pid), undefined);
  }
});

nodeTest("text actions cancel drags without breaking standalone clicks", () => {
  const { actionText } = createTuiActions(tui);
  const columns: number[] = [];
  const target = actionText("hint", (column) => columns.push(column));
  const event: Omit<tui.TuiMouseEvent, "type"> = {
    button: "left",
    x: 1,
    y: 0,
    screenX: 1,
    screenY: 0,
    width: 8,
    height: 2,
    ctrl: false,
    alt: false,
    shift: false,
  };
  target.handleMouse?.({ ...event, type: "press" });
  target.handleMouse?.({ ...event, type: "drag", x: 5 });
  target.handleMouse?.({ ...event, type: "release" });
  target.handleMouse?.({ ...event, type: "click" });
  assert.equal(columns.length, 0);
  target.handleMouse?.({ ...event, type: "click" });
  assert.deepEqual(columns, [1]);
});

nodeTest("packed hints treat NaN as zero width but retain an unlimited budget", () => {
  const { packedHints } = createTuiActions(tui);
  const items = [{ text: "hint", action: () => undefined }];
  assert.equal(packedHints(items, { width: Number.NaN }).render(8).join("").trim(), "");
  assert.equal(packedHints(items, { width: Infinity }).render(8).join("").trim(), "hint");
});

nodeTest("shutdown reports fall back from stderr to the active session profile", async (t) => {
  const dir = fixture(t);
  const session = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
  t.after(session.dispose);
  const consoleError = t.mock.method(console, "error", () => {
    throw new Error("closed stderr");
  });
  const context = t.mock.fn(() => session.context);
  const reporter = new BackgroundReporter(context);
  reporter.start(dir);
  reporter.shutdown();
  const dirB = join(dir, "second-profile");
  reporter.start(dirB);
  reporter.shutdown();
  reporter.report("owner", "diagnostic");
  assert.equal(consoleError.mock.callCount(), 1);
  assert.equal(context.mock.callCount(), 2);
  assert.equal(fs.existsSync(join(dir, "intercom", "background-errors.log")), false);
  assert.match(
    fs.readFileSync(join(dirB, "intercom", "background-errors.log"), "utf8"),
    /diagnostic/u,
  );
});

nodeTest(
  "background reporting deduplicates the most recent owners and resets on a new session",
  async (t) => {
    const dir = fixture(t);
    const session = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(session.dispose);
    const sink = t.mock.method(console, "error", () => undefined);
    const reporter = new BackgroundReporter(() => session.context);
    for (let index = 0; index < 512; index++) {
      reporter.report(String(index), "same failure");
    }
    reporter.report("0", "same failure");
    reporter.report("new", "same failure");
    reporter.report("0", "same failure");
    assert.equal(sink.mock.callCount(), 513);
    reporter.report("1", "same failure");
    assert.equal(sink.mock.callCount(), 514);
    reporter.shutdown();
    reporter.start();
    reporter.report("0", "same failure");
    assert.equal(sink.mock.callCount(), 515);
  },
);

nodeTest("message text spans require own offsets at whole code-point boundaries", () => {
  const text = "😀x";
  assert.equal(messageTextSpan(text, Object.create({ textStart: 0, textEnd: 3 })), undefined);
  assert.equal(messageTextSpan(text, { textStart: 1, textEnd: 3 }), undefined);
  assert.equal(messageTextSpan(text, { textStart: 0, textEnd: 1 }), undefined);
  assert.deepEqual(messageTextSpan(text, { textStart: -0, textEnd: -0 }), { start: 0, end: 0 });
  assert.deepEqual(messageTextSpan(text, { textStart: 2, textEnd: 3 }), { start: 2, end: 3 });
});
