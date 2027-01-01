import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as os from "node:os";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { readRunActivity, trackRunActivity } from "../../src/agent/activity.ts";
import { saveResult, saveTerminalResult } from "../../src/agent/runner-result.ts";
import { read, runDirectory, write, writeText } from "../../src/agent/storage.ts";
import { runTelemetry, UsageIndex } from "../../src/agent/usage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { observeReads } from "../support/runtime-fs.ts";

function syncMocks(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function fixture(t: TestContext): string {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "ps-record-"));
  t.after(() => dir.remove());
  return dir.path;
}

nodeIt("fast native turns publish usage and coalesce activity without fsync", async (t) => {
  const base = fixture(t);
  const manager = SessionManager.create(base, base);
  const journal = manager.getSessionFile();
  assert.ok(journal !== undefined);
  const launch = { ...usageLaunch(journal), sessionId: manager.getSessionId() };
  const dir = runDirectory(base, launch.id);
  const activity = path.join(dir, "activity.json");
  const telemetry = path.join(dir, "telemetry.json");
  const readTelemetry = () => runTelemetry(base, launch, undefined);
  const atProbe: ReturnType<typeof readTelemetry>[] = [];
  const native = await createNativeSessionFixture({
    agentDir: base,
    cwd: base,
    sessionManager: manager,
    configure(pi) {
      pi.registerTool({
        name: "probe",
        label: "Probe",
        description: "Read a local fixture.",
        parameters: obj({}),
        execute: () => {
          atProbe.push(readTelemetry());
          return Promise.resolve({
            content: [
              { type: "text", text: fs.readFileSync(path.join(base, "probe.txt"), "utf8") },
            ],
            details: undefined,
          });
        },
      });
    },
  });
  t.after(native.dispose);
  const fsync = fs.fsyncSync;
  const synced = new Set<number>();
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fsync(fd);
    synced.add(fs.fstatSync(fd).ino);
  });
  const rename = fs.renameSync;
  const publications: { file: string; temp: string; ino: number }[] = [];
  const atPublication: ReturnType<typeof readTelemetry>[] = [];
  t.mock.method(fs, "renameSync", (temp: string, file: string) => {
    rename(temp, file);
    publications.push({ file, temp, ino: fs.statSync(file).ino });
    if (file === telemetry) {
      atPublication.push(readTelemetry());
    }
  });
  const open = t.mock.method(fs, "openSync");
  const journalReads = () =>
    open.mock.calls.filter(({ arguments: [file, flags] }) => file === journal && flags === "r")
      .length;
  syncMocks(t);
  const live = new UsageIndex().watch(base, launch, new Set());
  t.after(live.close);
  const tracker = trackRunActivity(base, launch, native.session, live.refresh);
  t.after(tracker.close);
  let readsAtFinalTurnEnd: number | undefined;
  t.after(
    native.session.subscribe((event) => {
      if (event.type === "turn_end" && event.toolResults.length === 0) {
        readsAtFinalTurnEnd = journalReads();
      }
    }),
  );
  fs.writeFileSync(path.join(base, "probe.txt"), "fixture");
  const toolTurns = 16;
  const probesPerTurn = 3;
  native.faux.setResponses([
    ...Array.from({ length: toolTurns }, () =>
      fauxAssistantMessage(
        Array.from({ length: probesPerTurn }, () => fauxToolCall("probe", {})),
        { stopReason: "toolUse" },
      ),
    ),
    fauxAssistantMessage("Done."),
  ]);
  await native.session.prompt("Finish");
  const latest = readRunActivity(base, launch, "running");
  assert.ok(latest?.lastTurnAt !== undefined);
  assert.deepEqual(
    latest.recentTools.map(({ name }) => name),
    ["probe", "probe", "probe"],
  );
  const expectedSnapshots = Array.from({ length: toolTurns + 2 }, (_, turns) => ({
    turns,
    compactions: 0,
    costUsd: 0,
  }));
  assert.deepEqual(
    atProbe,
    expectedSnapshots
      .slice(1, -1)
      .flatMap((current) => Array.from({ length: probesPerTurn }, () => current)),
    "every probe runs and sees its published assistant turn",
  );
  assert.deepEqual(atPublication, expectedSnapshots, "each turn gets exactly one atomic snapshot");
  assert.deepEqual(readTelemetry(), expectedSnapshots.at(-1));
  assert.ok(readsAtFinalTurnEnd !== undefined && readsAtFinalTurnEnd > 0);
  assert.equal(
    journalReads(),
    readsAtFinalTurnEnd,
    "settling a current snapshot does not reopen the journal",
  );
  assert.equal(publications.filter(({ file }) => file === activity).length, 2);
  for (const file of [activity, telemetry]) {
    const updates = publications.filter((entry) => entry.file === file);
    const temps = updates.map(({ temp }) => temp);
    assert.ok(temps.every((temp) => temp.startsWith(`${file}.`) && temp.endsWith(".tmp")));
    assert.equal(new Set(temps).size, temps.length);
    for (const [i, update] of updates.entries()) {
      assert.equal(synced.has(update.ino), false, `${file} must not fsync`);
      assert.notEqual(update.ino, updates[i - 1]?.ino);
    }
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ["activity.json", "telemetry.json"]);
});

nodeIt("durable records sync the inode before publication and the directory afterward", (t) => {
  const dir = fixture(t);
  const fsync = fs.fsyncSync;
  const synced: number[] = [];
  const files = ["record.json", "launch.json", "result.json"].map((name) => path.join(dir, name));
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fsync(fd);
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      assert.equal(stat.ino, fs.statSync(dir).ino);
      const published = files[directories.length];
      assert.ok(published !== undefined);
      assert.equal(fs.statSync(published).ino, synced.at(-1));
      assert.equal(fs.statSync(published).nlink, 1);
      directories.push(stat.ino);
      return;
    }
    assert.ok(stat.size > 0);
    assert.equal(
      files.some((file) => fs.statSync(file, { throwIfNoEntry: false })?.ino === stat.ino),
      false,
    );
    synced.push(stat.ino);
  });
  const directories: number[] = [];
  syncMocks(t);
  write(path.join(dir, "record.json"), { ok: true });
  write(path.join(dir, "launch.json"), { prompt: "start" }, true);
  write(path.join(dir, "result.json"), { status: "completed" });
  assert.equal(directories.length, fs.constants.O_DIRECTORY > 0 ? files.length : 0);
  assert.deepEqual(
    synced,
    files.map((file) => fs.statSync(file).ino),
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "record.json"), "utf8")), {
    ok: true,
  });
  for (const file of files) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

nodeIt(
  "exclusive records remain complete and cannot be replaced when hard links are denied",
  (t) => {
    const dir = fixture(t);
    t.mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("Hard links are denied"), { code: "EACCES" });
    });
    syncMocks(t);
    const file = path.join(dir, "launch.json");
    const value = { prompt: "雪🦄".repeat(20_000) };
    write(file, value, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), value);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const publishedFiles = fs.readdirSync(dir).sort();
    assert.throws(() => write(file, { prompt: "loser" }, true), { code: "EEXIST" });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), value);
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      publishedFiles,
      "failed publication leaves no orphan files",
    );
  },
);

nodeIt("exclusive record failures do not publish data or hide unrelated filesystem errors", (t) => {
  const dir = fixture(t);
  const failure = Object.assign(new Error("I/O failure"), { code: "EIO" });
  t.mock.method(fs, "linkSync", () => {
    throw failure;
  });
  syncMocks(t);
  assert.throws(() => write(path.join(dir, "launch.json"), { prompt: "lost" }, true), failure);
  assert.deepEqual(fs.readdirSync(dir), []);
});

function writer(file: string, id: number, gate?: string) {
  const script = fileURLToPath(new URL("../fixtures/atomic-record-writer.mjs", import.meta.url));
  const child = spawn(
    process.execPath,
    [script, file, String(id), ...(gate === undefined ? [] : [gate])],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  return {
    child,
    ready: once(child, "message").then(([message]: readonly unknown[]) => message),
    exit: once(child, "exit"),
  };
}

nodeIt(
  "exclusive fallback admits one complete winner across independent writer processes",
  { timeout: 15_000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-atomic-race-"));
    const file = path.join(dir, "launch.json");
    const writers = Array.from({ length: 4 }, (_, id) => writer(file, id));
    t.after(async () => {
      writers.forEach(({ child }) => {
        child.kill("SIGKILL");
      });
      await Promise.all(writers.map(({ exit }) => exit));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    assert.deepEqual(await Promise.all(writers.map(({ ready }) => ready)), [
      "ready",
      "ready",
      "ready",
      "ready",
    ]);
    const outcomes = writers.map(({ child }) =>
      once(child, "message").then(([status]: readonly unknown[]) => {
        assert.ok(status === "published" || status === "exists");
        return status;
      }),
    );
    writers.forEach(({ child }) => {
      child.send("publish");
    });
    const results = await Promise.all(outcomes);
    const winner = results.findIndex((status) => status === "published");
    assert.notEqual(winner, -1);
    assert.deepEqual(
      results.sort((a, b) => a.localeCompare(b)),
      ["exists", "exists", "exists", "published"],
    );
    for (const { exit } of writers) {
      // The published backing must remain readable after every producer exits.
      assert.deepEqual(await exit, [0, null]);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      winner,
      body: "P".repeat(200_000),
    });
  },
);

nodeIt(
  "a writer killed after fsync cannot expose or reserve an unpublished exclusive record",
  { timeout: 15_000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-atomic-crash-"));
    const file = path.join(dir, "launch.json");
    const gate = path.join(dir, "publication");
    const { child, ready, exit } = writer(file, 0, gate);
    t.after(async () => {
      child.kill("SIGKILL");
      await exit;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    assert.equal(await ready, "ready");
    child.send("publish");
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(`${gate}.ready`)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, "writer reaches actual fsync");
      // The real fsync publication establishes the owner processed its input before this check.
      await delay(10);
    }
    assert.equal(fs.existsSync(file), false);
    child.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
    write(file, { prompt: "recovered" }, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { prompt: "recovered" });
  },
);

nodeIt("native run paths reject traversal and separators before accessing storage", () => {
  for (const id of [
    "",
    ".",
    "..",
    "../foreign",
    "/tmp/foreign",
    "run/child",
    "run\\child",
    "a".repeat(129),
  ]) {
    assert.throws(() => runDirectory("/owned", id), /Invalid run\/session ID/);
  }
  assert.equal(runDirectory("/owned", "run_12-abc"), path.join("/owned", "run_12-abc"));
});

nodeIt("saved owner reads preserve values with snapshot-sized reads and a 64 KiB ceiling", (t) => {
  const file = path.join(fixture(t), "question-owner.json");
  const schema = obj({ sessionId: str() }, { open: true });
  const lengths: number[] = [];
  observeReads(t, ({ length }) => {
    lengths.push(length);
  });
  const owner = '{"sessionId":"owner-🦄"}';
  fs.writeFileSync(file, owner);
  assert.deepEqual(read(file, schema), { sessionId: "owner-🦄" });
  assert.deepEqual(lengths, [Buffer.byteLength(owner)]);
  lengths.length = 0;
  fs.writeFileSync(file, '{"sessionId":"owner"}'.padEnd(70_000));
  assert.deepEqual(read(file, schema), { sessionId: "owner" });
  assert.deepEqual(lengths, [65_536, 4_464]);
});

nodeIt(
  "writeText publishes raw text durably, atomically, and with Termux exclusive fallback",
  (t) => {
    const dir = fixture(t);
    const fsync = fs.fsyncSync;
    const synced: number[] = [];
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      fsync(fd);
      synced.push(fs.fstatSync(fd).ino);
    });
    syncMocks(t);

    const plain = path.join(dir, "plain.txt");
    writeText(plain, "raw body\nline 2");
    assert.equal(fs.readFileSync(plain, "utf8"), "raw body\nline 2");
    assert.equal(fs.statSync(plain).mode & 0o777, 0o600);
    assert.ok(synced.includes(fs.statSync(plain).ino));

    const empty = path.join(dir, "empty.txt");
    writeText(empty, "", true);
    assert.equal(fs.readFileSync(empty, "utf8"), "");
    assert.throws(() => writeText(empty, "overwrite", true), { code: "EEXIST" });
    assert.equal(fs.readFileSync(empty, "utf8"), "");

    t.mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("Hard links denied"), { code: "EACCES" });
    });
    syncBuiltinESMExports();
    const symlinked = path.join(dir, "termux.txt");
    writeText(symlinked, "fallback text", true);
    assert.equal(fs.readFileSync(symlinked, "utf8"), "fallback text");
    assert.throws(() => writeText(symlinked, "loser", true), { code: "EEXIST" });
    assert.equal(fs.readFileSync(symlinked, "utf8"), "fallback text");
  },
);

nodeIt("saveResult and saveTerminalResult publish output.txt durably before result.json", (t) => {
  const base = fixture(t);
  const launchA = usageLaunch(path.join(base, "a.jsonl"));
  const dirA = runDirectory(base, launchA.id);
  fs.mkdirSync(dirA, { recursive: true });

  const order: string[] = [];
  const rename = fs.renameSync;
  const link = fs.linkSync;
  const fsync = fs.fsyncSync;
  const synced: number[] = [];
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fsync(fd);
    synced.push(fs.fstatSync(fd).ino);
  });
  t.mock.method(fs, "renameSync", (src: fs.PathLike, dst: fs.PathLike) => {
    rename(src, dst);
    order.push(`rename:${path.basename(String(dst))}`);
  });
  t.mock.method(fs, "linkSync", (src: fs.PathLike, dst: fs.PathLike) => {
    link(src, dst);
    order.push(`link:${path.basename(String(dst))}`);
  });
  syncMocks(t);

  saveResult(base, {
    result: {
      id: launchA.id,
      owner: launchA.owner,
      status: "completed",
      endedAt: 1,
    },
    output: "final reply",
    terminalFailure: false,
  });
  assert.deepEqual(order, ["rename:output.txt", "rename:result.json"]);
  assert.equal(fs.readFileSync(path.join(dirA, "output.txt"), "utf8"), "final reply");
  assert.ok(synced.includes(fs.statSync(path.join(dirA, "output.txt")).ino));

  order.length = 0;
  const launchB = { ...launchA, id: "22222222-2222-4222-8222-222222222222" };
  const dirB = runDirectory(base, launchB.id);
  fs.mkdirSync(dirB, { recursive: true });
  saveTerminalResult(base, launchB, false, "boom");
  assert.deepEqual(order, ["link:output.txt", "rename:result.json"]);
  assert.equal(fs.readFileSync(path.join(dirB, "output.txt"), "utf8"), "");
  assert.ok(synced.includes(fs.statSync(path.join(dirB, "output.txt")).ino));

  order.length = 0;
  const launchC = { ...launchA, id: "33333333-3333-4333-8333-333333333333" };
  const dirC = runDirectory(base, launchC.id);
  fs.mkdirSync(dirC, { recursive: true });
  writeText(path.join(dirC, "output.txt"), "preserved partial output");
  order.length = 0;
  saveTerminalResult(base, launchC, true, "stopped");
  assert.deepEqual(order, ["rename:result.json"]);
  assert.equal(fs.readFileSync(path.join(dirC, "output.txt"), "utf8"), "preserved partial output");
});
