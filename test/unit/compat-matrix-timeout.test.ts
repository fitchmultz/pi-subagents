import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runNodeChild } from "../../scripts/compat-matrix/common.ts";
import { isPidDead } from "../../src/pi-intercom/harness/paths.ts";

async function waitForFile(file: string): Promise<void> {
  while (!existsSync(file)) {
    const watcher = watch(dirname(file));
    try {
      if (!existsSync(file)) {
        await once(watcher, "change");
      }
    } finally {
      watcher.close();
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
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
writeFileSync(process.argv[2], \`\${process.pid}\n\`);`,
    );
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(0));
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "ignore" });
writeFileSync(process.argv[4], \`\${process.pid}\n\`);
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
      await waitForFile(readyFile);
      leaderPid = Number(readFileSync(readyFile, "utf8"));
      assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0);
      await waitForFile(pidFile);
      grandchildPid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
      t.mock.timers.tick(400);
      const result = await pending;
      assert.equal(result.timedOut, true);
      let dead = isPidDead(grandchildPid);
      for (let attempt = 0; !dead && attempt < 50; attempt += 1) {
        await delay(20);
        dead = isPidDead(grandchildPid);
      }
      assert.equal(dead, true, "timed-out process group must not survive");
    } finally {
      if (grandchildPid !== undefined && !isPidDead(grandchildPid)) {
        if (leaderPid !== undefined) {
          try {
            process.kill(-leaderPid, "SIGKILL");
          } catch {
            // Best-effort fixture cleanup.
          }
        }
        if (!isPidDead(grandchildPid)) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // Best-effort fixture cleanup.
          }
        }
      }
      await pending.catch(() => undefined);
      t.mock.timers.reset();
    }
  },
);
