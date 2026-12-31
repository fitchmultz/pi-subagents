import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import {
  ensureActor,
  inspectActorClaim,
  ownIdentity,
  requestStop,
  shells,
  signalProcess,
} from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { commandSchema } from "../../src/agent/contracts.ts";
import { enqueue, read, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { assertRecord, textAt } from "../support/assertions.ts";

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
