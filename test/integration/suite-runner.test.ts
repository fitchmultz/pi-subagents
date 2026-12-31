import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";
import { numberValue, readJson, record, text } from "../support/assertions.ts";
import { killIfPresent } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";

const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));
const supervisor = fileURLToPath(
  new URL("../../scripts/run-tests-supervisor.mjs", import.meta.url),
);
const isolatedHome = new URL("../support/isolated-home.ts", import.meta.url).href;

// Publish from the innermost process so cancellation cannot pass by stopping at startup.
const worker = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync("pending", JSON.stringify({
  home: process.env.HOME, runner: Number(process.argv[1]), test: process.ppid, worker: process.pid,
}));
fs.renameSync("pending", "ready");
setTimeout(() => process.exit(1), 30000);
`;

const blockedInner = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync("pending", JSON.stringify({
  home: process.env.HOME, suite: process.ppid, inner: process.pid,
}));
fs.renameSync("pending", "ready");
setTimeout(() => process.exit(1), 30000);
`;

const blockedSuite = `
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(blockedInner)}], {
  stdio: "ignore",
});
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function running(child: {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}): boolean {
  return child.exitCode === null && child.signalCode === null;
}

type StopReason = "SIGINT" | "SIGTERM" | "timeout" | "SIGKILL" | "supervisor-SIGKILL";

async function checkStop(mode: string, reason: StopReason) {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-stop-"));
  const file = join(fixture.path, "hold.mjs");
  const ready = join(fixture.path, "ready");
  const supervisorPid = join(fixture.path, "supervisor.pid");
  const preload = join(fixture.path, "supervisor.mjs");
  // Cancellation is only exercised once the innermost worker publishes readiness.
  // Cold Node launches can exceed five seconds on a busy host.
  const startupBudgetMs = 15_000;
  if (reason === "supervisor-SIGKILL") {
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(supervisor)}) {
  writeFileSync(${JSON.stringify(supervisorPid)}, JSON.stringify(process.pid));
}`,
    );
  }
  writeFileSync(
    file,
    `import ${JSON.stringify(isolatedHome)};
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(worker)}, String(process.ppid)], { stdio: "ignore" });`,
  );
  const child = spawn(
    process.execPath,
    [runner, mode, "--timeout-ms", String(startupBudgetMs), file],
    {
      cwd: fixture.path,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        HOME: fixture.path,
        TMPDIR: fixture.path,
        PI_INTERCOM_RUNTIME_DIR: join(fixture.path, "ic"),
        ...(reason === "supervisor-SIGKILL"
          ? { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
          : {}),
      },
    },
  );
  const exit = once(child, "exit");
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  let published: Record<string, unknown> | undefined;
  let root: string | undefined;
  try {
    await waitFor(
      () => existsSync(ready) || !running(child),
      "suite worker publication",
      startupBudgetMs,
    );
    assert.ok(existsSync(ready), errors);
    const publishedReady = record(readJson(ready));
    published = publishedReady;
    const suiteRoot = dirname(text(publishedReady["home"]));
    root = suiteRoot;
    assert.ok(existsSync(suiteRoot));
    if (reason === "supervisor-SIGKILL") {
      process.kill(numberValue(readJson(supervisorPid)), "SIGKILL");
    } else if (reason !== "timeout") {
      child.kill(reason);
    }
    await exit;
    const pids = [published["runner"], published["test"], published["worker"]].map(numberValue);
    if (reason === "SIGKILL") {
      await waitFor(
        () =>
          pids.every((pid) => isChildProcessZombie(pid) || !alive(pid)) && !existsSync(suiteRoot),
        "wrapper SIGKILL cleanup",
      );
    }
    for (const pid of pids) {
      if (!isChildProcessZombie(pid)) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
    }
    assert.equal(existsSync(suiteRoot), false, "suite home must be gone at wrapper exit");
    await closed;
    if (reason === "timeout") {
      assert.equal(child.exitCode, 1);
      assert.ok(errors.includes(`tests timed out after ${startupBudgetMs}ms`), errors);
    } else if (reason === "supervisor-SIGKILL") {
      assert.equal(child.exitCode, 1);
      assert.match(errors, /tests exited due to signal SIGKILL/);
    } else {
      assert.equal(child.signalCode, reason);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exit;
    }
    if (published !== undefined) {
      for (const value of [published["runner"], published["test"], published["worker"]]) {
        const pid = numberValue(value);
        if (alive(pid) && !isChildProcessZombie(pid)) {
          killIfPresent(pid);
        }
      }
    }
    if (root !== undefined && root !== "") {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

nodeTest("the three CLI shards run each file once and report assertion failures", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-shard-"));
  const trace = join(fixture.path, "visited");
  for (const suite of ["unit", "integration"]) {
    const files = ["a", "b", "c", "d"].map((name) => `${suite}-${name}.test.ts`);
    const failingFile = suite === "unit" ? files[0] : undefined;
    const directory = join(fixture.path, "test", suite);
    mkdirSync(directory, { recursive: true });
    for (const file of files) {
      writeFileSync(
        join(directory, file),
        `import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
test(${JSON.stringify(file)}, () => {
  appendFileSync(${JSON.stringify(trace)}, ${JSON.stringify(`${file}\n`)});
  ${file === failingFile ? 'assert.fail("intentional shard assertion");' : ""}
});`,
      );
    }
    const executed: string[] = [];
    for (let shard = 1; shard <= 3; shard++) {
      writeFileSync(trace, "");
      const run = spawnSync(process.execPath, [runner, suite, "--shard", `${shard}/3`], {
        cwd: fixture.path,
        encoding: "utf8",
        env: {
          HOME: fixture.path,
          TMPDIR: fixture.path,
          PI_INTERCOM_RUNTIME_DIR: join(fixture.path, "ic"),
        },
        timeout: 30_000,
      });
      assert.ifError(run.error);
      const output = run.stdout + run.stderr;
      const visited = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean);
      assert.ok(visited.length > 0, `${suite} shard ${shard}/3 ran no files:\n${output}`);
      if (failingFile !== undefined && visited.includes(failingFile)) {
        assert.equal(run.status, 1, output);
        assert.ok(output.includes(failingFile), output);
        assert.match(output, /ERR_ASSERTION/);
      } else {
        assert.equal(run.status, 0, output);
      }
      executed.push(...visited);
    }
    assert.deepEqual(executed.sort(), files, `${suite} shards must cover every file exactly once`);
  }
});

nodeTest("the suite watchdog rejects delays Node would clamp to one millisecond", () => {
  const result = spawnSync(
    process.execPath,
    [runner, "unit", "--timeout-ms", "2147483648", "unused.mjs"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--timeout-ms must be between 1 and 2147483647/);
});

nodeTest("suite cleanup failure only overrides a successful child", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-suite-cleanup-"));
  const preload = join(fixture.path, "cleanup.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rm = fs.rmSync;
fs.rmSync = (path, options) => {
  if (String(path).startsWith(${JSON.stringify(join(fixture.path, "run-"))})) {
    throw new Error("fixture suite cleanup failed");
  }
  return rm(path, options);
};
syncBuiltinESMExports();`,
  );
  for (const status of [0, 7]) {
    const child = spawn(
      process.execPath,
      ["--import", preload, supervisor, "-e", `process.exit(${status})`],
      {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { TMPDIR: fixture.path, COMPAT_REPORT_FILE: join(fixture.path, "outer.json") },
      },
    );
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    await once(child, "close");
    assert.equal(child.exitCode, status === 0 ? 1 : status, stderr);
    assert.match(stderr, /fixture suite cleanup failed/);
  }
});

nodeTest(
  "suite cancellation retires the runner group and its home",
  { concurrency: 2 },
  async (t) => {
    const cases = [
      ["unit", "SIGINT"],
      ["integration", "SIGTERM"],
      ["integration", "timeout"],
    ] as const;
    await Promise.all(
      cases.map(([mode, reason]) => t.test(`${mode} ${reason}`, () => checkStop(mode, reason))),
    );
  },
);

nodeTest(
  "wrapper SIGKILL retires explicit --test and run-suite groups and their homes",
  { concurrency: 2, skip: process.platform === "win32" },
  async (t) => {
    await Promise.all(
      ["unit", "integration"].map((mode) => t.test(mode, () => checkStop(mode, "SIGKILL"))),
    );
  },
);

nodeTest(
  "runner retires a suite abandoned by a killed supervisor",
  {
    skip: process.platform === "win32",
  },
  () => checkStop("integration", "supervisor-SIGKILL"),
);

nodeTest(
  "runner removes an abandoned home without signaling a child the supervisor already reaped",
  { skip: process.platform === "win32" },
  () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-suite-reaped-"));
    const testFile = join(fixture.path, "finished.mjs");
    const preload = join(fixture.path, "cleanup-crash.mjs");
    const home = join(fixture.path, "home-path");
    const signalTrace = join(fixture.path, "runner-signal");
    writeFileSync(testFile, "export {};");
    writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1] === ${JSON.stringify(supervisor)}) {
  const rm = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (String(path).startsWith(${JSON.stringify(join(fixture.path, "run-"))})) {
      fs.writeFileSync(${JSON.stringify(home)}, path);
      process.kill(process.pid, "SIGKILL");
    }
    return rm(path, options);
  };
  syncBuiltinESMExports();
}
if (process.argv[1] === ${JSON.stringify(runner)}) {
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (signal === "SIGKILL") fs.writeFileSync(${JSON.stringify(signalTrace)}, String(pid));
    return kill(pid, signal);
  };
}`,
    );
    const result = spawnSync(process.execPath, [runner, "unit", testFile], {
      cwd: fixture.path,
      env: {
        TMPDIR: fixture.path,
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        COMPAT_REPORT_FILE: join(fixture.path, "outer.json"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /tests exited due to signal SIGKILL/);
    const suiteHome = readFileSync(home, "utf8");
    assert.equal(
      existsSync(suiteHome),
      false,
      "the runner must remove the home left by the supervisor",
    );
    assert.equal(existsSync(signalTrace), false, "reaped suite PIDs must not be signaled again");
  },
);

nodeTest(
  "owner loss cleans a synchronously blocked suite and its group",
  { skip: process.platform === "win32" },
  async () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-blocked-"));
    const file = join(fixture.path, "blocked.mjs");
    const ready = join(fixture.path, "ready");
    writeFileSync(file, blockedSuite);
    const child = spawn(process.execPath, [supervisor, file], {
      cwd: fixture.path,
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {
        HOME: fixture.path,
        TMPDIR: fixture.path,
        PI_INTERCOM_RUNTIME_DIR: join(fixture.path, "ic"),
      },
    });
    const exited = once(child, "exit");
    let errors = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk;
    });
    let published: Record<string, unknown> | undefined;
    let root: string | undefined;
    try {
      await waitFor(
        () => existsSync(ready) || child.exitCode !== null,
        "blocked suite publication",
      );
      assert.ok(existsSync(ready), errors);
      const publishedReady = record(readJson(ready));
      published = publishedReady;
      const suiteRoot = text(publishedReady["home"]);
      root = suiteRoot;
      assert.ok(existsSync(suiteRoot));
      const pids = [publishedReady["suite"], publishedReady["inner"]].map(numberValue);
      child.disconnect();
      await waitFor(
        () =>
          (child.exitCode !== null || child.signalCode !== null) &&
          pids.every((pid) => isChildProcessZombie(pid) || !alive(pid)) &&
          !existsSync(suiteRoot),
        "blocked suite owner-loss cleanup",
      );
      for (const pid of pids) {
        if (!isChildProcessZombie(pid)) {
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
      }
      assert.equal(child.exitCode, 0, errors);
    } finally {
      if (running(child)) {
        try {
          child.disconnect();
        } catch {
          // The channel already closed with the supervisor.
        }
        await Promise.race([exited, delay(10_000)]);
        if (running(child)) {
          child.kill("SIGKILL");
          await exited;
        }
      }
      if (published !== undefined) {
        for (const value of [published["suite"], published["inner"]]) {
          const pid = numberValue(value);
          if (alive(pid) && !isChildProcessZombie(pid)) {
            killIfPresent(pid);
          }
        }
      }
      if (root !== undefined && root !== "") {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  },
);
