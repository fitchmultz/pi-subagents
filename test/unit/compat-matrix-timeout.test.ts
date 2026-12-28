import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { runNodeChild } from "../../scripts/compat-matrix/common.ts";
import { isPidDead } from "../../src/pi-intercom/harness/paths.ts";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";

const COMMON_MODULE_URL = pathToFileURL(
  resolve(import.meta.dirname, "../../scripts/compat-matrix/common.ts"),
).href;

async function waitForFile(file: string, signal: AbortSignal): Promise<void> {
  while (!existsSync(file)) {
    signal.throwIfAborted();
    const watcher = watch(dirname(file));
    try {
      if (!existsSync(file)) {
        await once(watcher, "change", { signal });
      }
    } finally {
      watcher.close();
    }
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
    const pending = runNodeChild([script, grandchildScript, pidFile, readyFile], {
      cwd: dir,
      env: process.env,
      timeoutMs: 400,
    });
    let leaderPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      await waitForFile(readyFile, t.signal);
      leaderPid = Number(readFileSync(readyFile, "utf8"));
      assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0);
      await waitForFile(pidFile, t.signal);
      grandchildPid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
      t.mock.timers.tick(400);
      const result = await pending;
      assert.equal(result.timedOut, true);
      assert.equal(
        await waitForDead(grandchildPid),
        true,
        "timed-out process group must not survive",
      );
    } finally {
      forceKillTree(leaderPid, grandchildPid);
      await pending.catch(() => undefined);
      t.mock.timers.reset();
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
