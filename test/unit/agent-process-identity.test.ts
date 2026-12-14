import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import { ownIdentity, signalProcess } from "../../src/agent/process.ts";
import {
  isChildProcessReplaced,
  observeChildProcessReplaced,
  readChildProcessIdentity,
} from "../../src/shared/post-exit-stdio-guard.ts";

nodeTest("Darwin never signals a PID whose repeated local birth masks a replacement", (t) => {
  t.mock.property(process, "platform", "darwin");
  const pid = 12345;
  const local = `Sun Nov 1 01:30:00 2026 ${pid}`;
  const identity = { pid, identity: local, token: "original", published: Date.UTC(2026, 10, 1, 6) };
  let utc: string | undefined = `Sun Nov 1 06:30:00 2026 ${pid}`;
  t.mock.method(
    childProcess,
    "execFileSync",
    (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const birth = options.env.TZ === "UTC0" ? utc : local;
      if (birth === undefined) {
        throw new Error("ps failed");
      }
      return birth;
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
    const previousPath = process.env.PATH;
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
      process.env.PATH = "/dev/null";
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
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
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
      if (process.getBuiltinModule("node:ffi") !== undefined) {
        assert.deepEqual(ps.mock.calls, [], "macOS libproc FFI avoids spawning /bin/ps");
      } else {
        assert.deepEqual(
          ps.mock.calls.map(({ arguments: [command, args] }) => [command, args?.[1]]),
          [
            ["/bin/ps", String(process.pid)],
            ["/bin/ps", String(child.pid)],
            ["/bin/ps", String(child.pid)],
          ],
        );
      }
    } finally {
      ps.mock.restore();
      syncBuiltinESMExports();
      child.stdin.end();
      await exited;
    }
  },
);
