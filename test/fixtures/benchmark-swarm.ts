// Run with node test/fixtures/benchmark-swarm.ts in a fresh process per sample.
// Times in ms: source import, 50 metadata publications and one warm inventory,
// exact Git index lookup, 1,000 frames of 50 rows, and 64 skipped wake intents.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";

using fixture = fs.mkdtempDisposableSync(join(tmpdir(), "pswarm-"));
const base = fixture.path;
process.env.PI_INTERCOM_RUNTIME_DIR = join(base, "ipc");
process.env.PI_CODING_AGENT_DIR = base;
process.env.HOME = base;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) {
    delete process.env[key];
  }
}
const start = performance.now();
const extension = await import("../../src/index.ts");
const startup = performance.now() - start;
assert.equal(typeof extension.default, "function");
const { write, writeActorRecord, enqueue, savedLaunch } =
  await import("../../src/agent/storage.ts");
const { writeLiveOverseerContext, readLiveOverseerContext } =
  await import("../../src/agent/overseer.ts");
const { executeOwnerRuns } = await import("../../src/agent/run-controls.ts");
const { trackedRequestPaths } = await import("../../src/pi-intercom/session-targets.ts");
const { sessionListFrames } = await import("../../src/pi-intercom/broker/framing.ts");
const { Mailbox } = await import("../../src/pi-intercom/bridge-mailbox.ts");
const { usageLaunch } = await import("../support/agent-launch.ts");

const launches = Array.from({ length: 50 }, () => {
  const id = randomUUID();
  return {
    ...usageLaunch(join(base, id, "session.jsonl")),
    id,
    rootId: id,
    ownerContext: "context ".repeat(500),
    standingRules: "rule ".repeat(800),
  };
});
function hasSync(value: object | null): value is Pick<fs.promises.FileHandle, "sync"> {
  return value !== null && "sync" in value && typeof value.sync === "function";
}
await using probe = await fs.promises.open(import.meta.filename, "r");
const fileHandle = Reflect.getPrototypeOf(probe);
assert.ok(hasSync(fileHandle));
const blocking = mock.method(fs, "fsyncSync");
const asynchronous = mock.method(fileHandle, "sync");
syncBuiltinESMExports();
const begin = performance.now();
const results = await Promise.allSettled(
  launches.map(async (launch) => {
    const dir = join(base, launch.id);
    writeLiveOverseerContext(base, launch);
    write(join(dir, "launch.json"), launch, true);
    enqueue(base, launch, { action: "run" });
    const identity = { pid: process.pid, identity: "unverified", token: launch.id };
    await writeActorRecord(join(dir, "actor.lock/claim.json"), identity);
    await writeActorRecord(join(dir, "actor.lock/process.json"), identity, true);
  }),
);
const spawn = performance.now() - begin;
const syncFsyncs = blocking.mock.callCount();
const asyncFsyncs = asynchronous.mock.callCount();
blocking.mock.restore();
asynchronous.mock.restore();
syncBuiltinESMExports();
assert.ok(results.every((result) => result.status === "fulfilled"));
assert.equal(readLiveOverseerContext(base)?.ownerContext, launches[0]?.ownerContext);
for (const launch of launches) {
  assert.deepEqual(savedLaunch(base, launch.id, launch.owner), launch);
  for (const file of [
    "actor.lock/claim.json",
    "actor.lock/process.json",
    `commands/${launch.id}.json`,
  ]) {
    assert.ok(fs.statSync(join(base, launch.id, file)).size > 0);
  }
}
const context = {
  base,
  owner: "parent",
  shutdown: new AbortController().signal,
  activeOverseer: () => null,
  scanCompletions: () => undefined,
  report: () => undefined,
};
const list = () => executeOwnerRuns(context, { action: "list" });
const prior = await list();
assert.doesNotMatch(JSON.stringify(prior.details), /unavailable/);
const listStart = performance.now();
const warm = await list();
const inventory = performance.now() - listStart;
assert.deepEqual(warm.details, prior.details);
let opens = 0;
let stats = 0;
const { openSync, statSync } = fs;
fs.openSync = (...args) => {
  opens++;
  return openSync(...args);
};
Object.assign(fs, {
  statSync: new Proxy(statSync, {
    apply(target, receiver, args: Parameters<typeof statSync>) {
      stats++;
      return Reflect.apply(target, receiver, args);
    },
  }),
});
syncBuiltinESMExports();
assert.deepEqual((await list()).details, prior.details);
Object.assign(fs, { openSync, statSync });
syncBuiltinESMExports();
const project = join(base, "git");
fs.mkdirSync(project);
execFileSync("git", ["init", "-q", project]);
fs.writeFileSync(join(project, "tracked.ts"), "");
execFileSync("git", ["-C", project, "add", "tracked.ts"]);
const gitStart = performance.now();
const paths = await trackedRequestPaths(project, ["tracked.ts", "absent.ts"]);
const tracked = performance.now() - gitStart;
assert.deepEqual(paths, ["tracked.ts"]);
const rows = launches.map((row) => ({
  id: row.id,
  name: "reader",
  cwd: "/repo",
  model: "test",
  workingOn: "changes 雪".repeat(30),
}));
const requestId = randomUUID();
const expected = JSON.stringify({ type: "sessions", requestId, more: true, sessions: rows });
let frames: string[] = [];
const frameStart = performance.now();
for (let i = 0; i < 1000; i++) {
  frames = sessionListFrames(requestId, rows, true);
}
const framing = performance.now() - frameStart;
assert.equal(frames[0], expected);
assert.equal(frames.length, 2);
const mailbox = new Mailbox(base, "AA".repeat(32), true);
try {
  const from = { id: "sender-id", name: "sender", cwd: "/repo", model: "test" };
  for (let i = 0; i <= 64; i++) {
    const content = { text: i === 64 ? "act" : "NOTE info" };
    assert.equal(
      mailbox.add({
        from,
        message: {
          id: `message-${i}`,
          timestamp: Date.now(),
          content,
        },
      }),
      "stored",
    );
  }
  const wakeStart = performance.now();
  const next = mailbox.nextNotification((row) => row.message.content.text === "act");
  const wake = performance.now() - wakeStart;
  assert.equal(next?.message.id, "message-64");
  assert.equal(mailbox.pendingNotifications().messages.length, 1);
  assert.equal(mailbox.page(0, 100).messages.length, 65);
  console.log(
    JSON.stringify({
      startup,
      spawn,
      syncFsyncs,
      asyncFsyncs,
      inventory,
      opens,
      stats,
      tracked,
      framing,
      wake,
    }),
  );
} finally {
  mailbox.close();
}
