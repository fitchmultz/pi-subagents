import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import {
  alive,
  observeAlive,
  ownIdentity,
  signalProcess,
  verifyProcess,
} from "../../src/agent/process.ts";
import {
  isChildProcessReplaced,
  isChildProcessZombie,
  observeChildProcessReplaced,
  observeChildProcessStatus,
  observeProcessExits,
  readChildProcessIdentity,
  readChildProcessStatus,
  readProcessClock,
} from "../../src/shared/post-exit-stdio-guard.ts";
import * as path from "node:path";

nodeTest("Darwin never signals a PID whose repeated local birth masks a replacement", (t) => {
  t.mock.property(process, "platform", "darwin");
  const pid = 12345;
  const local = `Sun Nov 1 01:30:00 2026 ${pid}`;
  const identity = { pid, identity: local, token: "original", published: Date.UTC(2026, 10, 1, 6) };
  let utc: string | undefined = `Sun Nov 1 06:30:00 2026 ${pid}`;
  t.mock.method(
    childProcess,
    "execFileSync",
    (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const birth = options.env["TZ"] === "UTC0" ? utc : local;
      if (birth === undefined) {
        throw new Error("ps failed");
      }
      return args.includes("state=") ? `S ${birth}` : birth;
    },
  );
  const kill = t.mock.method(process, "kill", () => true);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.equal(signalProcess(identity, "SIGTERM"), false);
  utc = undefined;
  assert.throws(() => signalProcess(identity, "SIGTERM"), /no signal sent/);
  assert.ok(kill.mock.calls.every(({ arguments: [, signal] }) => signal === 0));
  utc = `Sun Nov 1 05:30:00 2026 ${pid}`;
  assert.equal(signalProcess(identity, "SIGTERM"), true);
  assert.deepEqual(kill.mock.calls.at(-1)?.arguments, [-pid, "SIGTERM"]);
});

nodeTest(
  "macOS process birth and replacement proof do not depend on PATH",
  {
    skip: process.platform !== "darwin",
  },
  async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    await once(child, "spawn");
    const exited = once(child, "exit");
    const previousPath = process.env["PATH"];
    try {
      assert.ok(child.pid !== undefined);
      const expected = execFileSync(
        "/bin/ps",
        ["-p", String(child.pid), "-o", "lstart=", "-o", "pgid="],
        {
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C" },
        },
      )
        .trim()
        .replace(/\s+/g, " ");
      assert.match(expected, new RegExp(` ${child.pid}$`));
      const earlier = expected.replace(/\d{4} (\d+)$/, "2000 $1");
      assert.notEqual(earlier, expected);
      process.env["PATH"] = "/dev/null";
      assert.equal(readChildProcessIdentity(child.pid), expected);
      assert.equal(isChildProcessReplaced(child.pid, earlier, 0), true);
      assert.equal(
        await observeChildProcessReplaced(child.pid, expected, {
          mode: "allow-local-birth-match",
          published: 0,
        }),
        false,
      );
      assert.equal(
        await observeChildProcessReplaced(child.pid, expected, {
          mode: "require-monotonic-or-utc-proof",
          published: 0,
        }),
        true,
      );
      assert.equal(
        await observeChildProcessReplaced(child.pid, earlier, {
          mode: "allow-local-birth-match",
          published: 0,
        }),
        true,
      );
    } finally {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
      }
      child.stdin.end();
      await exited;
    }
  },
);

nodeTest(
  "ownIdentity only reuses the current process's native birth",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    await once(child, "spawn");
    const exited = once(child, "exit");
    const ps = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    try {
      assert.ok(child.pid !== undefined);
      const self = ownIdentity();
      const other = ownIdentity(child.pid);
      assert.notEqual(other.identity, "unverified");
      assert.deepEqual(ownIdentity(process.pid), self);
      assert.deepEqual(ownIdentity(child.pid), other);
      assert.deepEqual(
        ps.mock.calls.map(({ arguments: [command, args] }) => [command, args?.[1]]),
        [
          ["/bin/ps", String(process.pid)],
          ["/bin/ps", String(child.pid)],
          ["/bin/ps", String(child.pid)],
        ],
      );
    } finally {
      ps.mock.restore();
      syncBuiltinESMExports();
      child.stdin.end();
      await exited;
    }
  },
);

nodeTest(
  "Darwin status returns undefined when ps fails or is empty and unblocks reaped-PID exit detection",
  async (t) => {
    t.mock.property(process, "platform", "darwin");
    const pid = 54321;
    let psOutput: string | undefined = "";
    t.mock.method(childProcess, "execFileSync", () => {
      if (psOutput === undefined) {
        throw new Error("ps exited 1");
      }
      return psOutput;
    });
    t.mock.method(
      childProcess,
      "execFile",
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void,
      ) => {
        if (psOutput === undefined) {
          cb(new Error("ps exited 1"), "");
        } else {
          cb(null, psOutput);
        }
      },
    );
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
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    assert.equal(readChildProcessStatus(pid), undefined);
    assert.equal(await observeChildProcessStatus(pid), undefined);
    psOutput = undefined;
    assert.equal(readChildProcessStatus(pid), undefined);
    assert.equal(await observeChildProcessStatus(pid), undefined);
    assert.equal(
      alive({
        pid,
        token: "darwin-reaped-between-probes",
        identity: `Fri Dec 4 12:10:00 2026 ${pid}`,
        published: undefined,
      }),
      false,
    );
    assert.equal(probes, 2);
  },
);

nodeTest("observeProcessExits ignores trailing blank lines and non-positive PIDs", async (t) => {
  t.mock.property(process, "platform", "darwin");
  t.mock.method(
    childProcess,
    "execFile",
    (
      _cmd: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void,
    ) => {
      cb(null, "  123 Z Fri Dec 4 12:10:00 2026 123\n  \nnot-a-pid Z x\n");
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const exits = await observeProcessExits([
    { pid: 0, identity: "Fri Dec 4 12:10:00 2026 0", published: 0 },
    { pid: 123, identity: "Fri Dec 4 12:10:00 2026 123", published: 0 },
  ]);
  assert.deepEqual(exits, [false, true]);
});

nodeTest(
  "Linux allow-local-birth-match reads procfs once and Android clock memoizes only valid invariants",
  async (t) => {
    const bootUuid = "11111111-2222-3333-4444-555555555555";
    const timeNs = "time:[42]";
    let bootCalls = 0;
    let timeNsCalls = 0;
    let bootResponse: string | Error = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    let timeNsResponse: string | Error = "bad-ns";
    let procOpenCalls = 0;
    let procPidExists = false;

    const realReadFileSync = fs.readFileSync;
    const realReadlinkSync = fs.readlinkSync;
    const realOpenSync = fs.openSync;
    const realCloseSync = fs.closeSync;

    t.mock.method(
      fs,
      "readFileSync",
      (
        file: fs.PathOrFileDescriptor,
        options?: BufferEncoding | fs.ObjectEncodingOptions | null,
      ) => {
        const target = String(file);
        if (target === "/proc/sys/kernel/random/boot_id") {
          bootCalls += 1;
          if (bootResponse instanceof Error) {
            throw bootResponse;
          }
          return `${bootResponse}\n`;
        }
        if (target === "/proc/self/status") {
          return `NStgid:\t${process.pid}\n`;
        }
        if (target === "/proc/self/fd/77777/status") {
          return "Tgid:\t555\nPid:\t555\n";
        }
        if (target === "/proc/self/fd/77777/stat") {
          return `555 (node) S 1 555 555 ${Array<string>(15).fill("0").join(" ")} 999\n`;
        }
        if (typeof options === "string") {
          return realReadFileSync(file, options);
        }
        if (options === undefined || options === null) {
          return realReadFileSync(file);
        }
        return realReadFileSync(file, options);
      },
    );
    t.mock.method(fs, "readlinkSync", (file: fs.PathLike, options?: fs.EncodingOption) => {
      const target = String(file);
      if (target === "/proc/self/ns/time") {
        timeNsCalls += 1;
        if (timeNsResponse instanceof Error) {
          throw timeNsResponse;
        }
        return timeNsResponse;
      }
      if (target === "/proc/self/fd/77777/ns/pid") {
        return "pid:[7]";
      }
      return realReadlinkSync(file, options);
    });
    t.mock.method(
      fs,
      "openSync",
      (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        if (String(file) === "/proc/555") {
          procOpenCalls += 1;
          if (!procPidExists) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          return 77777;
        }
        return realOpenSync(file, flags, mode);
      },
    );
    t.mock.method(fs, "closeSync", (fd: number) => {
      if (fd === 77777) {
        return;
      }
      realCloseSync(fd);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const platform = t.mock.property(process, "platform", "android");
    // Failures and malformed values must never be cached.
    assert.equal(readProcessClock(), undefined);
    bootResponse = "not-a-uuid";
    assert.equal(readProcessClock(), undefined);
    bootResponse = bootUuid;
    assert.equal(readProcessClock(), undefined);
    assert.equal(bootCalls, 3);
    assert.equal(timeNsCalls, 3);

    // Once valid, both boot_id and ns/time are memoized across calls.
    timeNsResponse = timeNs;
    const firstClock = readProcessClock();
    const secondClock = readProcessClock();
    assert.ok(firstClock !== undefined && secondClock !== undefined);
    assert.equal(firstClock.boot, bootUuid);
    assert.equal(firstClock.namespace, timeNs);
    assert.equal(secondClock.boot, bootUuid);
    assert.equal(secondClock.namespace, timeNs);
    assert.equal(bootCalls, 3);
    assert.equal(timeNsCalls, 4);

    await t.test("Android retires a previous-boot owner of a reused PID", async (sub) => {
      const pid = 555;
      const identity = `Fri Dec 4 12:10:00 2026 ${pid}`;
      const claim = { pid, identity, published: undefined, token: "owner" };
      const previous = {
        ...claim,
        clock: { ...firstClock, boot: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
      };
      const claims = [
        previous,
        { ...claim, clock: firstClock },
        { ...claim, clock: { ...firstClock, namespace: "time:[43]" } },
        { ...claim, clock: { ...firstClock, boot: "not-a-uuid" } },
        claim,
      ];
      let visible = false;
      const psOutput = (args: readonly string[]) => {
        if (!visible) {
          return "";
        }
        if (args.includes("pid=")) {
          return `${pid} S 600\n`;
        }
        if (args.includes("etimes=")) {
          return "600\n";
        }
        return args.includes("state=") ? `S ${identity}` : identity;
      };
      const ps = sub.mock.method(
        childProcess,
        "execFileSync",
        (_command: string, args: readonly string[]) => psOutput(args),
      );
      sub.mock.method(
        childProcess,
        "execFile",
        (
          _command: string,
          args: readonly string[],
          _options: unknown,
          cb: (err: Error | null, stdout: string) => void,
        ) => cb(null, psOutput(args)),
      );
      const kill = sub.mock.method(process, "kill", () => {
        if (!visible) {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        return true;
      });
      syncBuiltinESMExports();
      sub.after(() => {
        sub.mock.restoreAll();
        syncBuiltinESMExports();
      });

      for (const psRow of [false, true]) {
        visible = psRow;
        const context = visible ? "matching ps birth" : "missing ps row and an EPERM PID";
        const exits = [true, false, false, false, false];
        for (const [index, candidate] of claims.entries()) {
          const clock = "clock" in candidate ? candidate.clock : undefined;
          assert.equal(
            isChildProcessReplaced(pid, identity, undefined, clock),
            exits[index],
            context,
          );
          assert.equal(
            await observeChildProcessReplaced(pid, identity, {
              mode: "allow-local-birth-match",
              clock,
            }),
            exits[index],
            context,
          );
        }
        assert.deepEqual(await observeProcessExits(claims), exits, context);
        const live = exits.map((exited) => !exited);
        assert.deepEqual(claims.map(alive), live, context);
        assert.deepEqual(await observeAlive(claims), live, context);
        const psCalls = ps.mock.callCount();
        assert.equal(signalProcess(previous, "SIGTERM"), false, context);
        assert.equal(ps.mock.callCount(), psCalls, context);
      }
      assert.ok(kill.mock.calls.every(({ arguments: [, signal] }) => signal === 0));
    });

    // On Linux allow-local-birth-match, readLinuxProcess runs once whether missing or replaced.
    platform.mock.restore();
    t.mock.property(process, "platform", "linux");
    const oldIdentity = `linux-v1 ${bootUuid} pid:[7] ${timeNs} 100`;
    assert.equal(
      await observeChildProcessReplaced(555, oldIdentity, { mode: "allow-local-birth-match" }),
      false,
    );
    assert.equal(procOpenCalls, 1);

    procPidExists = true;
    assert.equal(
      await observeChildProcessReplaced(555, oldIdentity, { mode: "allow-local-birth-match" }),
      true,
    );
    assert.equal(procOpenCalls, 2);
  },
);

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
