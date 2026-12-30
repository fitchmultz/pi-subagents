import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import fs from "node:fs";
import { Session } from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  alive,
  ensureActor,
  inspectActorClaim,
  observeAlive,
  ownIdentity,
  requestStop,
  shells,
  signalProcess,
  verifyProcess,
} from "../../src/agent/process.ts";
import { OwnershipLock, serializeLocalOwnership } from "../../src/agent/ownership-lock.ts";
import {
  detachAttachment,
  publishAttachment,
  retainedForRuntime,
} from "../../src/agent/attachment.ts";
import { stopChildren } from "../../src/agent/shutdown.ts";
import {
  executeOwnerRuns,
  releaseOwnerAttachment,
  releaseRetainedAttachments,
} from "../../src/agent/run-controls.ts";
import { commandSchema, type Attachment } from "../../src/agent/contracts.ts";
import { enqueue, read, write } from "../../src/agent/storage.ts";
import { ParentCheck } from "../../src/agent/parent-check.ts";
import {
  isChildProcessReplaced,
  isChildProcessZombie,
  observeChildProcessReplaced,
} from "../../src/shared/post-exit-stdio-guard.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { assertRecord, record, textAt } from "../support/assertions.ts";
import { hasErrorCode } from "../../src/shared/unknown.ts";

nodeTest(
  "a cancelled continuation leaves the queue without letting its successor overtake preflight",
  async () => {
    const key = "blocked-preflight";
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const order: string[] = [];
    const first = serializeLocalOwnership(key, async () => {
      order.push("first");
      started.resolve(undefined);
      await release.promise;
      order.push("released");
    });
    await started.promise;
    const cancelled = new AbortController();
    const enqueueSecond = () => {
      const operation = () => Promise.resolve(order.push("second"));
      return {
        callback: new WeakRef(operation),
        second: serializeLocalOwnership(key, operation, cancelled.signal),
      };
    };
    const { callback, second } = enqueueSecond();
    const reason = new Error("cancel only the second call");
    cancelled.abort(reason);
    const active = new AbortController();
    const third = serializeLocalOwnership(
      key,
      () => {
        assert.deepEqual(getEventListeners(active.signal, "abort"), []);
        return Promise.resolve(order.push("third"));
      },
      active.signal,
    );
    try {
      await assert.rejects(second, (error: unknown) => error === reason);
      assert.deepEqual(getEventListeners(cancelled.signal, "abort"), []);
      // WeakRef keeps its target alive for the creating job. Collect in the next
      // turn while the first operation is still blocked, without global GC flags.
      await nextTurn();
      const inspector = new Session();
      inspector.connect();
      try {
        await inspector.post("HeapProfiler.collectGarbage");
      } finally {
        inspector.disconnect();
      }
      assert.equal(callback.deref(), undefined);
      assert.deepEqual(order, ["first"]);
    } finally {
      release.resolve(undefined);
    }
    await Promise.all([first, third]);
    assert.deepEqual(order, ["first", "released", "third"]);
  },
);

nodeTest("Windows ownership accepts profile files without POSIX metadata", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-ownership-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const directory = path.join(base, "owner");
  const lock = path.join(directory, "ownership.lock");
  fs.mkdirSync(directory);
  t.mock.property(process, "platform", "win32");
  if ("getuid" in process) {
    t.mock.property(process, "getuid", undefined);
  }
  new OwnershipLock(directory).close();
  fs.chmodSync(lock, 0o666);
  new OwnershipLock(directory).close();
});

nodeTest("Windows ownership rejects linked directories and lock files", async (t) => {
  const windows = process.platform === "win32";
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-ownership-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.property(process, "platform", "win32");
  const directory = path.join(base, "owner");
  const alias = path.join(base, "alias");
  fs.mkdirSync(directory);
  fs.symlinkSync(directory, alias, "junction");
  assert.throws(() => new OwnershipLock(alias), /Unsafe agent ownership directory/);

  await t.test("rejects a linked lock file when file symlinks are available", (linkTest) => {
    const other = path.join(base, "other");
    fs.writeFileSync(other, "");
    try {
      fs.symlinkSync(other, path.join(directory, "ownership.lock"), "file");
    } catch (error) {
      if (windows && hasErrorCode(error, "EPERM")) {
        linkTest.skip("Creating file symlinks requires Windows privileges");
        return;
      }
      throw error;
    }
    assert.throws(() => new OwnershipLock(directory), /Unsafe agent ownership lock/);
  });
});

nodeTest("Windows actor liveness never uses ps or signals an unverified PID", async (t) => {
  t.mock.property(process, "platform", "win32");
  const execSync = t.mock.method(childProcess, "execFileSync", () => assert.fail("no Windows ps"));
  const exec = t.mock.method(childProcess, "execFile", () => assert.fail("no Windows ps"));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const pid = 12345;
  const kill = t.mock.method(process, "kill", (target: number, signal: number | string) => {
    assert.equal(target, pid);
    assert.equal(signal, 0);
    return true;
  });
  const identity = { ...ownIdentity(pid), token: "windows-actor", published: undefined };
  assert.equal(identity.identity, "unverified");
  assert.equal(isChildProcessZombie(pid), false);
  assert.deepEqual(await observeAlive([identity]), [true]);
  const posixBirth = "Fri Dec 4 12:10:00 2026 12345";
  assert.equal(isChildProcessReplaced(pid, posixBirth, 0), false);
  assert.equal(
    await observeChildProcessReplaced(pid, posixBirth, {
      mode: "allow-local-birth-match",
      published: 0,
    }),
    false,
  );
  assert.throws(() => signalProcess(identity, "SIGTERM"), /no signal sent/);
  assert.equal(kill.mock.callCount(), 2);
  assert.equal(execSync.mock.callCount(), 0);
  assert.equal(exec.mock.callCount(), 0);
});

nodeTest(
  "waiting for a stopping Darwin actor uses asynchronous ps",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stopping-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const directory = path.join(base, "run");
    const launch = usageLaunch(path.join(directory, "child.jsonl"));
    const token = "stopping-actor";
    write(path.join(directory, "actor.lock", "process.json"), {
      pid: process.pid,
      token,
      identity: "unverified",
    });
    write(path.join(directory, `stopping-${token}.json`), {});
    const signal = new AbortController();
    const cancelled = new Error("observed the stopping actor");
    const kill = process.kill.bind(process);
    t.mock.method(process, "kill", (pid: number, command: NodeJS.Signals | number) => {
      if (pid === process.pid && command === 0) {
        signal.abort(cancelled);
      }
      return kill(pid, command);
    });
    const blocking = t.mock.method(childProcess, "execFileSync");
    const batched = t.mock.method(childProcess, "execFile");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(ensureActor(base, launch, signal.signal), (error) => error === cancelled);
    assert.equal(
      batched.mock.calls.filter(({ arguments: [file] }) => file === "/bin/ps").length,
      1,
    );
    assert.equal(blocking.mock.callCount(), 0);
  },
);

nodeTest("Stop queues and reports a cooperative request without confirming exit", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-stop-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const launch = usageLaunch(path.join(base, "child.jsonl"));
  const directory = path.join(base, "run");
  const pid = 12345;
  const token = "windows-actor";
  write(path.join(directory, "launch.json"), launch);
  write(path.join(directory, "actor.lock", "process.json"), { pid, token, identity: "unverified" });
  t.mock.property(process, "platform", "win32");
  const kill = t.mock.method(process, "kill", (target: number, signal: number | string) => {
    assert.equal(target, pid);
    assert.equal(signal, 0, "an unverified PID may only be probed");
    return true;
  });

  const reply = await executeOwnerRuns(
    {
      base,
      owner: launch.owner,
      shutdown: new AbortController().signal,
      scanCompletions: () => undefined,
      report: (message) => assert.fail(message),
    },
    { action: "stop", id: launch.id },
  );
  assert.match(textAt(reply.content), /Stop requested; exit unconfirmed/);
  assert.doesNotMatch(textAt(reply.content), /No matching live actor/);
  assertRecord(reply.details);
  assert.match(String(reply.details["note"]), /Cooperative stop requested/);
  assert.equal(reply.details["stopAcknowledged"], false);
  assertRecord(reply.details["process"]);
  assert.equal(reply.details["process"]["exitKnown"], false);
  const command = reply.details["stopRequest"];
  assert.ok(typeof command === "string");
  const queued = read(path.join(directory, "commands", `${command}.json`), commandSchema);
  assert.equal(queued?.action, "stop");
  assert.equal(queued.actorToken, token);
  assert.equal(queued.runId, launch.id);
  assert.ok(fs.existsSync(path.join(directory, `stopping-${token}.json`)));
  assert.ok(kill.mock.callCount() > 0);
});

nodeTest("an exact exit receipt supersedes a recycled unverified Windows PID", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-recycled-actor-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const launch = usageLaunch(path.join(base, "child.jsonl"));
  const directory = path.join(base, launch.id);
  const pid = 12345;
  const token = "exited-actor";
  write(path.join(directory, "actor.lock", "process.json"), { pid, token, identity: "unverified" });
  t.mock.property(process, "platform", "win32");
  const kill = t.mock.method(process, "kill", (target: number, signal: number | string) => {
    assert.equal(target, pid);
    assert.equal(signal, 0);
    return true;
  });
  const receipt = { pid, code: 0, signal: null, at: Date.now() };
  write(path.join(directory, "exit-other-generation.json"), receipt);
  const expectedExit = path.join(directory, `exit-${token}.json`);
  write(expectedExit, { ...receipt, pid: pid + 1 });
  assert.equal(inspectActorClaim(base, launch).kind, "uncertain");
  assert.equal(kill.mock.callCount(), 1);
  write(expectedExit, receipt);
  assert.equal(inspectActorClaim(base, launch).kind, "actor-exited");
  assert.deepEqual(requestStop(base, launch), {
    command: undefined,
    cooperativeActor: undefined,
    targets: [],
  });
  assert.equal(kill.mock.callCount(), 1, "an authoritative receipt must precede probing the PID");
});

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

nodeTest("Stop rejects before publication if a recorded native birth cannot be verified", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stop-birth-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const launch = usageLaunch(path.join(base, "child.jsonl"));
  const directory = path.join(base, "run");
  const pid = 12345;
  const token = "recorded-actor";
  write(path.join(directory, "actor.lock", "process.json"), {
    pid,
    token,
    identity: "Fri Dec 4 12:10:00 2026 12345",
  });
  t.mock.property(process, "platform", "darwin");
  t.mock.method(childProcess, "execFileSync", () => {
    throw new Error("Native birth lookup unavailable");
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(process, "kill", (target: number, signal: number | string) => {
    assert.equal(target, pid);
    assert.equal(signal, 0, "birth failure must not authorize signaling");
    return true;
  });

  assert.throws(() => requestStop(base, launch), /Cannot verify actor process identity/);
  assert.equal(fs.existsSync(path.join(directory, "commands")), false);
  assert.equal(fs.existsSync(path.join(directory, `stopping-${token}.json`)), false);
});

nodeTest(
  "native shell inventory reads publications once and ignores unpublished backing files",
  (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-records-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    t.mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("Hard links are denied"), { code: "EACCES" });
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const identity = { pid: 12345, identity: "native-birth", token: "shell-token" };
    const file = path.join(base, "run", "shells", identity.token, "shell.json");
    write(file, identity, true);
    const inventory = () =>
      shells(base, launch, identity.token).map(({ pid, identity: birth, token }) => ({
        pid,
        identity: birth,
        token,
      }));
    assert.deepEqual(inventory(), [identity]);
    fs.writeFileSync(`${file}.abandoned.data`, '{"pid":');
    fs.writeFileSync(`${file}.abandoned.tmp`, '{"pid":');
    assert.deepEqual(inventory(), [identity]);
    fs.unlinkSync(path.join(path.dirname(file), fs.readlinkSync(file)));
    assert.throws(
      inventory,
      /missing native shell identity/,
      "a dangling publication is ambiguous",
    );
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (name: fs.PathLike, flags: string | number) => {
      if (name === file) {
        fs.unlinkSync(file); // A pruner won after readdir but before read.
      }
      return open(name, flags);
    });
    syncBuiltinESMExports();
    assert.deepEqual(inventory(), [], "a removed publication is no longer a signal target");
  },
);

nodeTest(
  "ambiguous actor liveness cannot reclaim its claim or authorize a stop signal",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-actor-liveness-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = usageLaunch(path.join(base, "child.jsonl"));
    const identity = { ...ownIdentity(), token: "original-token" };
    const lock = path.join(base, "run", "actor.lock");
    const file = path.join(lock, "process.json");
    write(file, identity);
    const original = fs.readFileSync(file, "utf8");
    const signals: Array<string | number | undefined> = [];
    t.mock.method(process, "kill", (_pid: number, signal?: string | number) => {
      signals.push(signal);
      throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
    });
    await ensureActor(base, launch);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(
      fs.readdirSync(lock),
      ["process.json"],
      "no replacement claim or process was published",
    );
    const owned = { ...identity, published: undefined };
    assert.throws(() => signalProcess(owned, "SIGTERM"), /liveness is ambiguous/);
    assert.deepEqual(signals, process.platform === "darwin" ? [0, 0, 0] : [0, 0]);
  },
);

nodeTest(
  "routine liveness reads births without blocking and reaches signal-time verdicts",
  { skip: process.platform === "android" && "Android replacement needs a native clock bound" },
  async (t) => {
    const sleeper = () => spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
    const children = Array.from({ length: 5 }, sleeper);
    t.after(() => {
      for (const { pid } of children) {
        // A failed spawn has no PID; never signal the runner's own group.
        if (pid === undefined || pid <= 0) {
          continue;
        }
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
    });
    await Promise.all(children.map((child) => once(child, "spawn")));
    const claims = children.map((child) => {
      assert.ok(child.pid !== undefined);
      const claim = { ...ownIdentity(child.pid), published: Date.now() };
      assert.notEqual(claim.identity, "unverified", "detached sleepers lead their groups");
      return claim;
    });
    const [first, second, third, dead, reused] = claims;
    assert.ok(
      first !== undefined &&
        second !== undefined &&
        third !== undefined &&
        dead !== undefined &&
        reused !== undefined,
      "expected five distinct ownership claims",
    );
    const exited = new Promise((resolve) => {
      children[3]?.once("exit", resolve);
    });
    process.kill(-dead.pid, "SIGKILL");
    await exited;
    const earlier =
      process.platform === "linux"
        ? reused.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) + 1n))
        : reused.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    const cases = [
      [first, true],
      [second, true],
      [third, true],
      [dead, false],
      // A different birth recorded before this PID's birth proves replacement.
      [{ ...reused, identity: earlier, published: 0 }, false],
      // An incomparable legacy birth stays possibly owned.
      [{ ...reused, identity: "legacy-birth" }, true],
    ] as const;
    const blocking = t.mock.method(childProcess, "execFileSync");
    const batched = t.mock.method(childProcess, "execFile");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const ps = (calls: ReadonlyArray<{ arguments: readonly unknown[] }>) =>
      calls.filter(
        (call) =>
          typeof call.arguments[0] === "string" && path.basename(call.arguments[0]) === "ps",
      ).length;
    const verdicts = await observeAlive(cases.map(([claim]) => claim));
    assert.deepEqual(
      verdicts,
      cases.map(([, expected]) => expected),
    );
    assert.equal(ps(blocking.mock.calls), 0, "routine observation never waits on a sync ps");
    assert.equal(
      ps(batched.mock.calls),
      process.platform === "linux" ? 0 : 1,
      "one UTC snapshot for all comparable live claims, or native Linux birth reads",
    );
    assert.equal(alive(dead), false);
    assert.equal(verifyProcess({ ...dead, token: "dead-shell" }), false);
    assert.equal(ps(blocking.mock.calls), 0, "a reaped PID needs no synchronous ps lookup");
    assert.deepEqual(
      cases.map(([claim]) => alive(claim)),
      verdicts,
      "the synchronous owner reaches the same verdicts",
    );
  },
);

// Audit mode can report a denied permission while allowing the operation.
function canOpenLibproc(): boolean {
  const ffi = process.getBuiltinModule("node:ffi");
  if (ffi === undefined) {
    return false;
  }
  assertRecord(ffi);
  assert.ok(typeof ffi["dlopen"] === "function");
  let handle: unknown;
  try {
    handle = Reflect.apply(ffi["dlopen"], ffi, ["/usr/lib/libproc.dylib"]);
  } catch (error) {
    if (hasErrorCode(error, "ERR_ACCESS_DENIED")) {
      return false;
    }
    throw error;
  }
  assertRecord(handle);
  const dispose: unknown = Reflect.get(handle, Symbol.dispose);
  assert.ok(typeof dispose === "function");
  Reflect.apply(dispose, handle, []);
  return true;
}

nodeTest(
  "a parent check acts once, only while current and for the attachment generation it observed",
  { skip: process.platform === "android" && "Android replacement needs a native clock bound" },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "parent-check-"));
    const file = path.join(root, "attachment.json");
    const parents = [0, 1].map(() =>
      spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" }),
    );
    t.after(() => {
      for (const { pid } of parents) {
        // A failed spawn has no PID; never signal the runner's own group.
        if (pid !== undefined && pid > 0) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already reaped.
          }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    await Promise.all(parents.map((child) => once(child, "spawn")));
    const [goneChild, adopterChild] = parents;
    assert.ok(goneChild !== undefined && adopterChild !== undefined, "expected two parents");
    assert.ok(goneChild.pid !== undefined && adopterChild.pid !== undefined);
    const gone = ownIdentity(goneChild.pid);
    const adopter = ownIdentity(adopterChild.pid);
    // The permission model allows fixture files but forbids the publisher's fsync.
    const publish = (attachment: Attachment) => fs.writeFileSync(file, JSON.stringify(attachment));
    const attach = (parent: typeof gone, generation: string, attached = true) => {
      publish({ ...parent, generation, attached });
    };
    const exited = once(goneChild, "exit");
    process.kill(-gone.pid, "SIGKILL");
    await exited;
    let stops = 0;
    const stop = () => {
      stops += 1;
    };
    const check = new ParentCheck(file, stop, []);

    attach(gone, "old");
    const first = check.check();
    // A check in flight absorbs later ticks instead of starting another observation.
    await Promise.all([first, check.check()]);
    assert.equal(stops, 1, "a dead parent detaches the child once");

    attach(adopter, "new");
    const observed = t.mock.method(childProcess, "execFile");
    syncBuiltinESMExports();
    await Promise.all([check.check(), check.check()]);
    await check.check();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const nativeBirth =
      process.platform === "linux" || (process.platform === "darwin" && canOpenLibproc());
    assert.equal(
      observed.mock.calls.filter(
        (call) =>
          typeof call.arguments[0] === "string" && path.basename(call.arguments[0]) === "ps",
      ).length,
      nativeBirth ? 0 : 2,
      "live parents need no ps with native births, otherwise one per non-overlapping tick",
    );
    assert.equal(stops, 1, "a live parent keeps the child");

    attach(gone, "old");
    const stale = check.check();
    // A newer parent adopts the child before the old parent's death is settled.
    attach(adopter, "new");
    await stale;
    assert.equal(stops, 1, "a verdict about a replaced attachment never stops the child");

    attach(gone, "new");
    const abandoned = check.check();
    check.cancel();
    await abandoned;
    assert.equal(stops, 1, "a check settling after its loop ended no longer acts");

    publish({ ...adopter, generation: "switched", attached: false, retainsChildren: true });
    await check.check();
    assert.equal(
      stops,
      1,
      "a switched-away live parent retaining children keeps the child running",
    );

    publish({ ...gone, generation: "switched-gone", attached: false, retainsChildren: true });
    await check.check();
    assert.equal(stops, 2, "a switched-away parent that has exited stops the retained child");

    attach(adopter, "new", false);
    const released = check.check();
    assert.equal(stops, 3, "a released attachment detaches at once");
    await released;

    if (process.platform === "darwin") {
      // The same live PID now represents a process born after this older publication.
      const earlier = adopter.identity.replace(/\d{4} (\d+)$/, "2000 $1");
      attach({ ...adopter, identity: earlier }, "reused");
      fs.utimesSync(file, 1, 1);
      await check.check();
      assert.equal(stops, 4, "a fresh kernel birth must not obscure proven PID reuse");
    }
  },
);

nodeTest(
  "exact-prompt retry fails closed on both empty actor.lock and exited launcher claims",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-actor-reclaim-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const launch = {
      ...usageLaunch(path.join(base, "child.jsonl")),
      cwd: base,
    };
    fs.writeFileSync(launch.sessionFile, "");
    write(path.join(base, launch.id, "launch.json"), launch);
    enqueue(base, launch, { action: "run" });
    const retry = () =>
      executeOwnerRuns(
        {
          base,
          owner: launch.owner,
          shutdown: new AbortController().signal,
          scanCompletions: () => undefined,
          report: () => undefined,
        },
        { action: "continue", id: launch.id, prompt: launch.prompt },
      );
    const lock = path.join(base, "run", "actor.lock");
    fs.mkdirSync(lock, { recursive: true });
    assert.equal(inspectActorClaim(base, launch).kind, "uncertain");
    await assert.rejects(retry(), /Actor launch is ambiguous/);
    await assert.rejects(ensureActor(base, launch), /ambiguous/);
    assert.equal(fs.existsSync(lock), true);

    const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(exited, "exit");
    assert.ok(exited.pid !== undefined);
    const claim = { pid: exited.pid, identity: "dead-launcher-birth", token: "exited-launcher" };
    const claimFile = path.join(lock, "claim.json");
    write(claimFile, claim);
    assert.equal(inspectActorClaim(base, launch).kind, "launcher-only");
    await assert.rejects(retry(), /Actor launch is ambiguous/);
    await assert.rejects(ensureActor(base, launch), /retained claim prevents duplicate launch/);
    assert.deepEqual(JSON.parse(fs.readFileSync(claimFile, "utf8")), claim);
  },
);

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
  "alive treats a Linux process reaped between signal-0 probe and procfs lookup as exited",
  (t) => {
    const pid = 987654;
    t.mock.property(process, "platform", "linux");
    let probes = 0;
    t.mock.method(process, "kill", (target: number, signal?: number | string) => {
      assert.equal(target, pid);
      assert.equal(signal, 0);
      probes += 1;
      if (probes === 1) {
        return true;
      }
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
    assert.equal(
      alive({
        pid,
        token: "reaped-between-probes",
        identity: "linux-v1 00000000-0000-0000-0000-000000000000 pid:[1] time:[1] 1",
        published: undefined,
      }),
      false,
    );
    assert.equal(probes, 2);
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
