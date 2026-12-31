import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ownIdentity } from "../../src/agent/process.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import {
  detachAttachment,
  publishAttachment,
  retainedForRuntime,
} from "../../src/agent/attachment.ts";
import { stopChildren } from "../../src/agent/shutdown.ts";
import {
  releaseOwnerAttachment,
  releaseRetainedAttachments,
} from "../../src/agent/run-controls.ts";
import { commandSchema } from "../../src/agent/contracts.ts";
import { read, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";

nodeTest("Child shutdown waits for an unverified Windows actor without signaling it", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-shutdown-"));
  const child = spawn(process.execPath, ["-e", "process.on('message', () => process.exit(0))"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(() => {
    child.kill();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await once(child, "spawn");
  assert.ok(child.pid !== undefined);
  const launch = usageLaunch(path.join(base, "child.jsonl"));
  const directory = path.join(base, launch.id);
  const token = "windows-actor";
  write(path.join(directory, "launch.json"), launch);
  write(path.join(directory, "actor.lock", "process.json"), {
    pid: child.pid,
    token,
    identity: "unverified",
  });
  t.mock.property(process, "platform", "win32");
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: number | string) => {
    assert.equal(pid, child.pid);
    assert.equal(signal, 0);
    return kill(pid, signal);
  });

  const reports: string[] = [];
  const shutdown = stopChildren(base, launch.owner, (message) => reports.push(message));
  const commands = fs.readdirSync(path.join(directory, "commands"));
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.ok(command !== undefined);
  const queued = read(path.join(directory, "commands", command), commandSchema);
  assert.equal(queued?.action, "stop");
  assert.equal(queued.actorToken, token);
  assert.equal(await Promise.race([shutdown.then(() => "done"), nextTurn("waiting")]), "waiting");

  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.send("exit");
  await shutdown;
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.deepEqual(reports, []);
});

nodeTest(
  "releaseOwnerAttachment aborts stopChildren when a new main attaches under OwnershipLock",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-release-race-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const dir = path.join(base, launch.id);
    fs.mkdirSync(path.join(dir, "actor.lock"), { recursive: true });
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: "tok-live" });
    publishAttachment(base, ownIdentity(), "gen-old", false);

    // Simulate a new main attaching right as stopChildren acquires OwnershipLock(base).
    const writeFileSync = fs.writeFileSync;
    const realRename = fs.renameSync.bind(fs);
    const reports: string[] = [];
    const attachmentFile = path.join(base, "attachment.json");
    let replaced = false;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!replaced && to === attachmentFile) {
        const current = record(JSON.parse(fs.readFileSync(attachmentFile, "utf8")));
        if (current["attached"] !== true) {
          replaced = true;
          writeFileSync(
            attachmentFile,
            JSON.stringify({ ...ownIdentity(), generation: "gen-new", attached: true }),
          );
        }
      }
    });
    syncBuiltinESMExports();
    try {
      await releaseOwnerAttachment({
        base,
        owner: launch.owner,
        matches: (attachment) => attachment.generation === "gen-old",
        report: (message) => reports.push(message),
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(replaced, true);
    assert.equal(
      fs.existsSync(path.join(dir, "commands")),
      false,
      "newly attached main's child must not receive a stop command",
    );
    assert.equal(reports.length, 0);

    // Also verify stopChildren exits early during OwnershipLock(base) contention
    // when canContinue() becomes false (a new owner took over).
    const checkCounts = { skip: 0, proceed: 0 };
    const lock = new OwnershipLock(base);
    try {
      await stopChildren(
        base,
        launch.owner,
        (message) => reports.push(message),
        () => {
          checkCounts.skip += 1;
          return false;
        },
      );
    } finally {
      lock.close();
    }
    assert.equal(checkCounts.skip, 1);
    assert.equal(fs.existsSync(path.join(dir, "commands")), false);

    // When the lock clears and the attachment is still retired, stopChildren proceeds to stop.
    const liveChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    t.after(() => {
      if (liveChild.exitCode === null && liveChild.signalCode === null) {
        liveChild.kill("SIGKILL");
      }
    });
    await once(liveChild, "spawn");
    assert.ok(liveChild.pid !== undefined);
    write(path.join(dir, "actor.lock", "process.json"), {
      ...ownIdentity(liveChild.pid),
      token: "tok-live-stop",
    });
    const proceedCount = () => checkCounts.proceed;
    const liveLock = new OwnershipLock(base);
    let stopLive: Promise<void>;
    try {
      stopLive = stopChildren(
        base,
        launch.owner,
        (message) => reports.push(message),
        () => {
          checkCounts.proceed += 1;
          return true;
        },
      );
      await nextTurn();
      assert.equal(fs.existsSync(path.join(dir, "commands")), false);
      assert.ok(proceedCount() >= 1);
    } finally {
      liveLock.close();
    }
    await stopLive;
    assert.ok(proceedCount() >= 2);
    assert.equal(fs.existsSync(path.join(dir, "commands")), true);
  },
);

nodeTest(
  "stopChildren returns once every target is confirmed exited without re-probing reused PIDs",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shutdown-no-reprobe-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await exited;
      fs.rmSync(base, { recursive: true, force: true });
    });
    await once(child, "spawn");
    assert.ok(child.pid !== undefined);
    const childPid = child.pid;
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const dir = path.join(base, launch.id);
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "actor.lock", "process.json"), {
      ...ownIdentity(childPid),
      token: "tok-reused-after-exit",
    });
    const realKill = process.kill.bind(process);
    let sawSigterm = false;
    let sawEsrch = false;
    let probesAfterEsrch = 0;
    t.mock.method(process, "kill", (pid: number, signal?: number | string) => {
      if ((pid === childPid || pid === -childPid) && signal === "SIGTERM") {
        sawSigterm = true;
        return realKill(pid, signal);
      }
      if (pid === childPid && signal === 0 && sawSigterm) {
        if (sawEsrch) {
          probesAfterEsrch += 1;
          // Simulate another user's process reusing the PID after exit was already confirmed.
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        sawEsrch = true;
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }
      return realKill(pid, signal);
    });
    const reports: string[] = [];
    await stopChildren(base, launch.owner, (message) => reports.push(message));
    assert.equal(sawSigterm, true);
    assert.equal(sawEsrch, true, "expected child exit confirmation via ESRCH");
    assert.equal(probesAfterEsrch, 0, "already-exited PIDs must not be re-probed after Phase 1");
    assert.deepEqual(reports, []);
  },
);

nodeTest(
  "shutdown reads launches only for a live actor or a surviving detached shell",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shutdown-candidates-"));
    const children = Array.from({ length: 2 }, () =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    const exits = children.map((child) => once(child, "exit"));
    t.after(async () => {
      children.forEach((child) => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      });
      await Promise.all(exits);
      fs.rmSync(base, { recursive: true, force: true });
    });
    await Promise.all(children.map((child) => once(child, "spawn")));
    const [actor, shell] = children;
    assert.ok(actor?.pid !== undefined && shell?.pid !== undefined);
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const save = (id: string) =>
      write(path.join(base, id, "launch.json"), {
        ...launch,
        id,
        rootId: id,
        prompt: "large historical prompt".repeat(10_000),
      });
    const claim = (id: string, pid: number) =>
      write(path.join(base, id, "actor.lock", "process.json"), { ...ownIdentity(pid), token: id });
    const receipt = (id: string) =>
      write(path.join(base, id, `exit-${id}.json`), {
        pid: process.pid,
        code: 0,
        signal: null,
        at: 1,
      });
    for (const id of ["historical", "exited", "active", "detached"]) {
      save(id);
    }
    claim("exited", process.pid);
    receipt("exited");
    claim("active", actor.pid);
    claim("detached", process.pid);
    receipt("detached");
    write(path.join(base, "detached", "shells", "detached", "native.json"), {
      ...ownIdentity(shell.pid),
      token: "detached",
    });

    const opens = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.mock.restore();
      syncBuiltinESMExports();
    });
    const reports: string[] = [];
    await stopChildren(base, launch.owner, (message) => reports.push(message));
    const launchReads = opens.mock.calls
      .map((call) => call.arguments[0])
      .filter((file): file is string => typeof file === "string" && file.endsWith("/launch.json"));
    assert.deepEqual(
      launchReads,
      ["active", "detached"].map((id) => path.join(base, id, "launch.json")),
    );
    assert.deepEqual(reports, []);
    assert.deepEqual(await Promise.all(exits), [
      [null, "SIGTERM"],
      [null, "SIGTERM"],
    ]);
  },
);

nodeTest(
  "shutdown recovers lost root launches quietly and reports invalid roots only once",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shutdown-root-recovery-"));
    const roots = ["lost", "corrupt", "foreign"] as const;
    const children = roots.map(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    const exits = children.map((child) => once(child, "exit"));
    t.after(async () => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      await Promise.all(exits);
      fs.rmSync(base, { recursive: true, force: true });
    });
    await Promise.all(children.map((child) => once(child, "spawn")));
    const owner = "owner";
    for (const [index, rootId] of roots.entries()) {
      const child = children[index];
      assert.ok(child?.pid !== undefined);
      const directory = path.join(base, rootId);
      write(path.join(directory, "actor.lock", "process.json"), {
        ...ownIdentity(child.pid),
        token: rootId,
      });
      const root = {
        ...usageLaunch(path.join(directory, "child.jsonl")),
        id: rootId,
        rootId,
        owner,
      };
      const id = `z-${rootId}`;
      write(path.join(base, id, "launch.json"), { ...root, id, predecessor: rootId });
      if (rootId === "corrupt") {
        fs.writeFileSync(path.join(directory, "launch.json"), "{");
      } else if (rootId === "foreign") {
        write(path.join(directory, "launch.json"), { ...root, owner: "another-owner" });
      }
    }
    const reports: string[] = [];
    await stopChildren(base, owner, (message) => reports.push(message));
    assert.deepEqual(
      reports.map((message) => message.split(":")[0]),
      ["Child shutdown corrupt", "Child shutdown foreign"],
    );
    assert.deepEqual(
      await Promise.all(exits),
      roots.map(() => [null, "SIGTERM"]),
    );
  },
);

nodeTest("retired attachments request all owned stops before joining any actor", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retained-parallel-"));
  const children = ["first", "second"].map(() =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    }),
  );
  const exits = children.map((child) => once(child, "exit"));
  t.after(async () => {
    children.forEach((child) => {
      child.stdin.end();
    });
    await Promise.all(exits);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await Promise.all(children.map((child) => once(child, "spawn")));
  const retained = children.map((child, index) => {
    assert.ok(child.pid !== undefined);
    const base = path.join(root, `owner-${index}`);
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const dir = path.join(base, launch.id);
    fs.mkdirSync(base);
    publishAttachment(base, ownIdentity(), `gen-${index}`, false);
    assert.equal(
      detachAttachment({ runtime: root, base, owner: launch.owner, matches: () => true }),
      true,
    );
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "actor.lock", "process.json"), {
      pid: child.pid,
      identity: "unverified",
      token: `tok-${index}`,
    });
    return dir;
  });
  const reports: string[] = [];
  const release = releaseRetainedAttachments(root, (message) => reports.push(message));
  try {
    await nextTurn();
    for (const dir of retained) {
      const commands = path.join(dir, "commands");
      assert.ok(fs.existsSync(commands), "both stops must be queued before either actor exits");
      const [file] = fs.readdirSync(commands);
      assert.ok(file !== undefined);
      assert.equal(read(path.join(commands, file), commandSchema)?.action, "stop");
    }
    assert.equal(retainedForRuntime(root).length, 2, "both actors are still running");
  } finally {
    children.forEach((child) => {
      child.stdin.end();
    });
    await release;
  }
  assert.deepEqual(await Promise.all(exits), [
    [0, null],
    [0, null],
  ]);
  assert.deepEqual(retainedForRuntime(root), []);
  assert.deepEqual(reports, []);
});
