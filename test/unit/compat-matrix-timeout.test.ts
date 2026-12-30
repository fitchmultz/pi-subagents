import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openBaseSession } from "../../scripts/compat-matrix/coding-agent-fixture.ts";
import { isPathUnder, runNodeChild } from "../../scripts/compat-matrix/common.ts";
import { SmokeProcesses } from "../../scripts/real-pi-processes.mjs";
import { isPidDead } from "../../src/pi-intercom/harness/paths.ts";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";
import { json, records, text } from "../support/assertions.ts";

const repository = resolve(import.meta.dirname, "../..");
const COMMON_MODULE_URL = pathToFileURL(
  resolve(import.meta.dirname, "../../scripts/compat-matrix/common.ts"),
).href;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

async function waitForFile(file: string, signal: AbortSignal): Promise<void> {
  while (!existsSync(file)) {
    signal.throwIfAborted();
    await new Promise<void>((resolveDelay) => {
      realSetTimeout(resolveDelay, 20);
    });
  }
}

function isProcessExited(pid: number): boolean {
  return isPidDead(pid) || isChildProcessZombie(pid);
}

async function waitForDead(pid: number): Promise<boolean> {
  let dead = isProcessExited(pid);
  for (let attempt = 0; !dead && attempt < 50; attempt += 1) {
    await delay(20);
    dead = isProcessExited(pid);
  }
  return dead;
}

function forceKillTree(leaderPid: number | undefined, grandchildPid: number | undefined): void {
  if (leaderPid !== undefined && !isProcessExited(leaderPid)) {
    try {
      process.kill(-leaderPid, "SIGKILL");
    } catch {
      // Best-effort fixture cleanup.
    }
    if (!isProcessExited(leaderPid)) {
      try {
        process.kill(leaderPid, "SIGKILL");
      } catch {
        // Best-effort fixture cleanup.
      }
    }
  }
  if (grandchildPid !== undefined && !isProcessExited(grandchildPid)) {
    if (leaderPid !== undefined) {
      try {
        process.kill(-leaderPid, "SIGKILL");
      } catch {
        // Best-effort fixture cleanup.
      }
    }
    if (!isProcessExited(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Best-effort fixture cleanup.
      }
    }
  }
}

nodeTest("path containment distinguishes dot-prefixed children from parent traversal", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ps-cell-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  const child = join(root, "..child");
  const sibling = join(dir, "root-other");
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling);
  assert.equal(isPathUnder(root, root), true);
  assert.equal(isPathUnder(child, root), true);
  assert.equal(isPathUnder(dir, root), false);
  assert.equal(isPathUnder(sibling, root), false);
});

nodeTest(
  "a terminated matrix cell with truncated JSON does not discard earlier or later reports",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-cell-report-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of [
      "scripts/compat-matrix",
      "src/shared",
      "dist",
      "node_modules/@earendil-works/pi-coding-agent",
      "official/node_modules/@earendil-works/pi-durable",
      "official/node_modules/@earendil-works/pi-roam/dist/src/api/v1",
      "official/node_modules/.bin",
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const file of ["scripts/compat-matrix/common.ts", "src/shared/unknown.ts"]) {
      symlinkSync(join(repository, file), join(root, file));
    }
    const entry = "scripts/verify-6cell-matrix.mjs";
    copyFileSync(join(repository, entry), join(root, entry));
    for (const file of [
      "dist/index.js",
      "official/node_modules/@earendil-works/pi-roam/dist/src/api/v1/testing-register.js",
      "official/node_modules/.bin/pi-roam",
    ]) {
      writeFileSync(join(root, file), "");
    }
    writeFileSync(join(root, "package.json"), '{"type":"module","version":"0.0.0"}');
    const cellSource = `
      import { writeFileSync, writeSync } from "node:fs";
      import { join } from "node:path";
      const cell = Number(process.env.COMPAT_CELL);
      const file = process.env.COMPAT_REPORT_FILE;
      if (cell === 3) {
        writeFileSync(join(process.env.TMPDIR, "owned-state"), "interrupted fixture");
        writeFileSync(file, "{");
        writeSync(1, "cell stdout diagnostic\\n");
        writeSync(2, "cell stderr diagnostic\\n");
        process.kill(process.pid, "SIGTERM");
      } else {
        writeFileSync(file, JSON.stringify({ cell, passed: true }));
      }
    `;
    for (const cell of ["coding-agent", "durable", "roam"]) {
      writeFileSync(join(root, `scripts/compat-matrix/cell-${cell}.ts`), cellSource);
    }
    const result = spawnSync(
      process.execPath,
      [entry, "--cells", "1,3,5", "--hosts-dir", root, "--json"],
      {
        cwd: root,
        env: { ...process.env, TMPDIR: root, COMPAT_REPORT_FILE: join(root, "outer-report.json") },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const reports = records(json(result.stdout)["cells"]);
    assert.deepEqual(
      reports.map((report) => [report["cell"], report["passed"]]),
      [
        [1, true],
        [3, false],
        [5, true],
      ],
    );
    const diagnostic = text(reports[1]?.["error"]);
    assert.match(diagnostic, /terminated by signal SIGTERM/);
    assert.match(diagnostic, /cell stdout diagnostic/);
    assert.match(diagnostic, /cell stderr diagnostic/);
    assert.match(diagnostic, /Could not read cell report .*: .*JSON/);
    const retained = /kept interrupted cell 3 directory (.+)/.exec(result.stderr)?.[1];
    assert.ok(retained !== undefined, result.stderr);
    assert.equal(readFileSync(join(retained, "owned-state"), "utf8"), "interrupted fixture");
    assert.deepEqual(readdirSync(dirname(retained)), ["3"]);
  },
);

nodeTest("real-Pi smoke rejects timeouts larger than Node's timer range", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ps-timer-range-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    ["scripts/real-pi-smoke.mjs", "--timeout-ms", "2147483648"],
    {
      cwd: repository,
      env: { PATH: root, PI_REAL_SMOKE_TEST_ROOT: root },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--timeout-ms must be between 1 and 2147483647 milliseconds/);
});

nodeTest(
  "smoke cleanup drains a known broker before reporting a persistent PID read failure",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-smoke-pids-"));
    const unreadable = join(root, "agent/sessions/agent-runs/broken/actor.lock/process.json");
    mkdirSync(resolve(unreadable, ".."), { recursive: true });
    mkdirSync(join(root, "ic"));
    writeFileSync(unreadable, "{");
    const broker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const exited = once(broker, "exit");
    assert.ok(broker.pid !== undefined);
    t.after(async () => {
      broker.kill("SIGKILL");
      await exited;
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(root, "ic/broker.pid"), `${broker.pid}\n`);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const processes = new SmokeProcesses({
      cwd: root,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: join(root, "agent"),
        PI_INTERCOM_RUNTIME_DIR: join(root, "ic"),
      },
      signal: t.signal,
      timeoutMs: 1000,
      root,
    });
    const stopped = processes.stop();
    // Observe publication and process death before advancing the collection clock.
    try {
      assert.equal(await waitForDead(broker.pid), true, "the broker PID was still discovered");
      t.mock.timers.tick(10_001);
      await assert.rejects(
        Promise.race([stopped, delay(1000, undefined, { ref: false })]),
        /Could not finish owned-process cleanup.*process\.json: .*JSON/,
      );
    } finally {
      rmSync(unreadable, { force: true });
      await stopped.catch(() => undefined);
    }
  },
);

nodeTest(
  "smoke cleanup discovers a detached child when pgrep is unavailable",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-smoke-ps-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, "bin");
    mkdirSync(bin);
    if (process.platform !== "darwin") {
      const ps = process.env["PATH"]
        ?.split(delimiter)
        .map((dir) => join(dir, "ps"))
        .find((path) => existsSync(path));
      assert.ok(ps !== undefined, "fixture needs the system ps");
      symlinkSync(resolve(ps), join(bin, "ps"));
    }
    const marker = join(root, "detached.pid");
    const child = `
import { renameSync, writeFileSync } from "node:fs";
writeFileSync("pending", String(process.pid));
renameSync("pending", "detached.pid");
setInterval(() => {}, 1000);`;
    const leader = `
import { spawn } from "node:child_process";
spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(child)}], {
  detached: true, stdio: "ignore",
});
setInterval(() => {}, 1000);`;
    const processes = new SmokeProcesses({
      cwd: root,
      env: {
        PATH: bin,
        PI_CODING_AGENT_DIR: join(root, "agent"),
        PI_INTERCOM_RUNTIME_DIR: join(root, "ic"),
      },
      signal: t.signal,
      timeoutMs: 12_000,
      root,
    });
    const run = processes
      .run("fixture launcher", process.execPath, ["--input-type=module", "-e", leader])
      .catch(() => {
        // The owned launcher is stopped during cleanup.
      });
    let pid: number | undefined;
    let stopping = false;
    try {
      await waitForFile(marker, AbortSignal.timeout(3000));
      pid = Number(readFileSync(marker, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
      stopping = true;
      await processes.stop();
      assert.equal(await waitForDead(pid), true, "detached child must be discovered through ps");
    } finally {
      try {
        if (!stopping) {
          await processes.stop();
        }
      } finally {
        forceKillTree(undefined, pid);
        await run;
      }
    }
  },
);

nodeTest(
  "coding-agent cleanup restores the environment but retains files when process ownership is unresolved",
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-cell-retain-"));
    const originalEnv = process.env;
    t.after(() => {
      process.env = originalEnv;
      rmSync(root, { recursive: true, force: true });
    });
    process.env = {
      ...originalEnv,
      TMPDIR: root,
      COMPAT_REPORT_FILE: join(root, "report.json"),
      PI_INTERCOM_RUNTIME_DIR: join(root, "ambient-ic"),
    };
    const environment = () =>
      [
        "HOME",
        "PI_CODING_AGENT_DIR",
        "PI_INTERCOM_RUNTIME_DIR",
        "PI_PACKAGE_DIR",
        "PI_OFFLINE",
      ].map((key) => process.env[key]);
    const before = environment();
    const setupError = new Error("fixture broker did not start");
    const cleanupError = new Error("fixture process ownership unresolved");
    let fixtureRoot: string | undefined;
    let runtimeDir: string | undefined;
    t.mock.method(SmokeProcesses.prototype, "run", () => Promise.reject(setupError));
    t.mock.method(SmokeProcesses.prototype, "stop", () => {
      fixtureRoot = process.env["HOME"];
      runtimeDir = process.env["PI_INTERCOM_RUNTIME_DIR"];
      return Promise.reject(cleanupError);
    });

    await assert.rejects(
      openBaseSession({
        signal: t.signal,
        packageRoot: repository,
        hostRoot: join(repository, "node_modules/@earendil-works/pi-coding-agent"),
        inMemory: false,
        keepTemp: false,
      }),
      { cause: cleanupError },
    );
    assert.deepEqual(environment(), before);
    assert.ok(fixtureRoot !== undefined);
    assert.ok(runtimeDir !== undefined);
    assert.equal(dirname(fixtureRoot), root);
    assert.equal(dirname(runtimeDir), root);
    assert.ok(existsSync(fixtureRoot), "the fixture root is needed by potentially live processes");
    assert.ok(
      existsSync(runtimeDir),
      "the Intercom runtime is needed by potentially live processes",
    );
  },
);

nodeTest(
  "runNodeChild kills the timed-out process group before resolving",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ps-cell-timeout-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pidFile = join(dir, "grandchild.pid");
    const readyFile = join(dir, "leader.ready");
    const grandchildScript = join(dir, "grandchild.mjs");
    const script = join(dir, "cell.mjs");
    writeFileSync(
      grandchildScript,
      `import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
writeFileSync(\`\${process.argv[2]}.tmp\`, \`\${process.pid}\\n\`);
renameSync(\`\${process.argv[2]}.tmp\`, process.argv[2]);`,
    );
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(0));
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "ignore" });
writeFileSync(\`\${process.argv[4]}.tmp\`, \`\${process.pid}\\n\`);
renameSync(\`\${process.argv[4]}.tmp\`, process.argv[4]);
setInterval(() => {}, 1000);`,
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const readinessAbort = new AbortController();
    const readinessTimeout = realSetTimeout(() => {
      readinessAbort.abort(new Error("timed out waiting for child readiness"));
    }, 10_000);
    let childReady = false;
    const childTimeoutMs = 400;
    const pending = runNodeChild([script, grandchildScript, pidFile, readyFile], {
      cwd: dir,
      env: process.env,
      timeoutMs: childTimeoutMs,
    });
    void pending.then(
      (result) => {
        if (!childReady) {
          readinessAbort.abort(
            new Error(
              `child exited before readiness (status=${String(result.status)}, signal=${String(result.signal)}, timedOut=${String(result.timedOut)})`,
            ),
          );
        }
      },
      (error: unknown) => {
        if (!childReady) {
          readinessAbort.abort(new Error("child failed before readiness", { cause: error }));
        }
      },
    );
    const readinessSignal = AbortSignal.any([t.signal, readinessAbort.signal]);
    let leaderPid: number | undefined;
    let grandchildPid: number | undefined;
    let timeoutTicked = false;
    try {
      await waitForFile(readyFile, readinessSignal);
      leaderPid = Number(readFileSync(readyFile, "utf8"));
      assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0);
      await waitForFile(pidFile, readinessSignal);
      grandchildPid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
      childReady = true;
      t.mock.timers.tick(childTimeoutMs);
      timeoutTicked = true;
      const result = await pending;
      assert.equal(result.timedOut, true);
      assert.equal(
        await waitForDead(grandchildPid),
        true,
        "timed-out process group must not survive",
      );
    } finally {
      realClearTimeout(readinessTimeout);
      if (!timeoutTicked) {
        t.mock.timers.tick(childTimeoutMs + 3_000);
      }
      forceKillTree(leaderPid, grandchildPid);
      await pending.catch(() => undefined);
      t.mock.timers.reset();
    }
  },
);

nodeTest(
  "runNodeChild gives a cancelled cell its configured cleanup grace",
  { skip: process.platform === "win32", timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ps-cell-grace-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, "cell.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync("stopping", "");
  setTimeout(() => {
    writeFileSync("cleaned", "");
    process.exit(0);
  }, 3300);
});
writeFileSync("ready", "");
setInterval(() => {}, 1000);`,
    );
    const cancellation = new AbortController();
    const pending = runNodeChild([script], {
      cwd: dir,
      env: process.env,
      signal: cancellation.signal,
      killGraceMs: 5000,
      timeoutMs: 4000,
    });
    try {
      await waitForFile(join(dir, "ready"), AbortSignal.timeout(3000));
    } finally {
      cancellation.abort();
      const result = await pending;
      assert.equal(result.status, 0);
      assert.equal(existsSync(join(dir, "stopping")), true);
      assert.equal(existsSync(join(dir, "cleaned")), true);
    }
  },
);

for (const scenario of [
  {
    name: "SIGINT tears down active detached cell and SIGTERM-ignoring grandchild",
    signal: "SIGINT" as const,
    leaderIgnoresSigterm: false,
  },
  {
    name: "SIGTERM escalates to SIGKILL when detached cell leader and grandchild ignore SIGTERM",
    signal: "SIGTERM" as const,
    leaderIgnoresSigterm: true,
  },
  {
    name: "SIGHUP tears down active detached cell and SIGTERM-ignoring grandchild",
    signal: "SIGHUP" as const,
    leaderIgnoresSigterm: false,
  },
]) {
  nodeTest(
    `supervisor cancellation via ${scenario.name}`,
    { skip: process.platform === "win32", timeout: 15_000 },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "ps-cell-cancel-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const pidFile = join(dir, "grandchild.pid");
      const readyFile = join(dir, "leader.ready");
      const grandchildScript = join(dir, "grandchild.mjs");
      const cellScript = join(dir, "cell.mjs");
      const supervisorScript = join(dir, "supervisor.mjs");
      writeFileSync(
        grandchildScript,
        `import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
writeFileSync(\`\${process.argv[2]}.tmp\`, \`\${process.pid}\\n\`);
renameSync(\`\${process.argv[2]}.tmp\`, process.argv[2]);`,
      );
      writeFileSync(
        cellScript,
        `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {${scenario.leaderIgnoresSigterm ? "" : " process.exit(0); "}});
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "ignore" });
writeFileSync(\`\${process.argv[4]}.tmp\`, \`\${process.pid}\\n\`);
renameSync(\`\${process.argv[4]}.tmp\`, process.argv[4]);
setInterval(() => {}, 1000);`,
      );
      writeFileSync(
        supervisorScript,
        `import { installSupervisorSignalHandlers, runNodeChild } from ${JSON.stringify(COMMON_MODULE_URL)};
const signals = installSupervisorSignalHandlers();
try {
  await runNodeChild(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 60_000,
  });
} finally {
  signals.dispose();
  signals.exitIfSignaled();
}`,
      );
      const supervisor = spawn(
        process.execPath,
        [supervisorScript, cellScript, grandchildScript, pidFile, readyFile],
        { cwd: dir, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const earlyExit = new AbortController();
      const onEarlyExit = (code: number | null, sig: NodeJS.Signals | null) => {
        earlyExit.abort(
          new Error(`supervisor exited before ready (code=${String(code)}, signal=${String(sig)})`),
        );
      };
      supervisor.once("exit", onEarlyExit);
      const readySignal = AbortSignal.any([t.signal, earlyExit.signal]);
      let leaderPid: number | undefined;
      let grandchildPid: number | undefined;
      try {
        await waitForFile(readyFile, readySignal);
        leaderPid = Number(readFileSync(readyFile, "utf8").trim());
        assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0);
        await waitForFile(pidFile, readySignal);
        grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
        assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
        supervisor.off("exit", onEarlyExit);
        assert.equal(
          isProcessExited(leaderPid),
          false,
          "cell leader should be running before cancel",
        );
        assert.equal(
          isProcessExited(grandchildPid),
          false,
          "cell grandchild should be running before cancel",
        );

        const closed = once(supervisor, "close", { signal: t.signal });
        supervisor.kill(scenario.signal);
        await closed;
        assert.equal(supervisor.exitCode, null);
        assert.equal(supervisor.signalCode, scenario.signal);
        assert.equal(
          await waitForDead(leaderPid),
          true,
          "detached cell leader must not survive supervisor cancellation",
        );
        assert.equal(
          await waitForDead(grandchildPid),
          true,
          "detached cell grandchild must not survive supervisor cancellation",
        );
      } finally {
        supervisor.off("exit", onEarlyExit);
        if (supervisor.exitCode === null && supervisor.signalCode === null) {
          supervisor.kill("SIGTERM");
          await once(supervisor, "close", { signal: AbortSignal.timeout(4000) }).catch(async () => {
            if (supervisor.exitCode === null && supervisor.signalCode === null) {
              supervisor.kill("SIGKILL");
              await once(supervisor, "close").catch(() => undefined);
            }
          });
        }
        forceKillTree(leaderPid, grandchildPid);
      }
    },
  );
}
