import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import {
  agyConversationIndexPath,
  agyStateDir,
  agyWakeDir,
  agyWakeFilePath,
  pruneStaleAgyFiles,
  readConversationIndex,
  writeConversationIndex,
} from "../../src/pi-intercom/agy/paths.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { testDirectory } from "../support/regression-directory.ts";

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  assert.ok(child.pid !== undefined);
  return child.pid;
}

nodeIt(
  "a shared agent directory preserves live indexes from another runtime without routing to them",
  async (t) => {
    const dead = await deadPid();
    const root = testDirectory(t, "ic-");
    const first = path.join(root, "a");
    t.mock.property(process, "env", {
      ...process.env,
      PI_CODING_AGENT_DIR: path.join(root, "agent"),
      PI_INTERCOM_RUNTIME_DIR: first,
    });
    const live = {
      socketPath: agyControlSocketPath(process.pid),
      lsPid: process.pid,
      mcpPid: process.pid,
    };
    const deadLs = { socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: process.pid };
    writeConversationIndex("foreign-live", live);
    writeConversationIndex("foreign-ls", deadLs);
    writeConversationIndex("foreign-mcp", { ...live, mcpPid: dead });
    writeConversationIndex("foreign-dead", { ...deadLs, mcpPid: dead });
    writeConversationIndex("foreign-invalid", { ...live, mcpPid: -1 });

    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(root, "b");
    assert.equal(readConversationIndex("foreign-live"), undefined);
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(agyConversationIndexPath("foreign-dead")), false);
    assert.equal(fs.existsSync(agyConversationIndexPath("foreign-invalid")), false);
    process.env["PI_INTERCOM_RUNTIME_DIR"] = first;
    assert.deepEqual(readConversationIndex("foreign-live"), live);
    assert.deepEqual(readConversationIndex("foreign-ls"), deadLs);
    assert.deepEqual(readConversationIndex("foreign-mcp"), { ...live, mcpPid: dead });
    pruneStaleAgyFiles();
    assert.equal(readConversationIndex("foreign-ls"), undefined);
    assert.equal(readConversationIndex("foreign-mcp"), undefined);
  },
);

nodeIt("conversation indexes require safe PIDs and the language server's own socket", () => {
  fs.mkdirSync(agyStateDir(), { recursive: true, mode: 0o700 });
  const id = "invalid-index";
  const file = agyConversationIndexPath(id);
  const valid = {
    lsPid: process.pid,
    mcpPid: process.pid,
    socketPath: agyControlSocketPath(process.pid),
  };
  fs.writeFileSync(file, JSON.stringify(valid));
  assert.deepEqual(readConversationIndex(id), valid);
  fs.writeFileSync(file, "{");
  assert.equal(readConversationIndex(id), undefined);
  pruneStaleAgyFiles();
  assert.equal(fs.existsSync(file), false);
  for (const invalid of [
    { socketPath: "/tmp/evil.sock" },
    { socketPath: agyControlSocketPath(process.pid + 1) },
    ...[-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].flatMap((pid) => [
      { lsPid: pid },
      { mcpPid: pid },
    ]),
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...valid, ...invalid }));
    assert.equal(readConversationIndex(id), undefined);
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(file), false);
  }
});

nodeIt(
  "pruneStaleAgyFiles removes dead-PID conv and wake files while keeping live entries",
  async (t) => {
    const expiredPid = await deadPid();
    const stateDir = agyStateDir();
    const wakeDir = agyWakeDir();
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(wakeDir, { recursive: true, mode: 0o700 });

    const deadConvId = "dead-conv-1001";
    const deadWakeOnlyId = "dead-wake-1002";
    const liveConvId = "live-conv-1003";
    const deadConvPath = agyConversationIndexPath(deadConvId);
    const liveConvPath = agyConversationIndexPath(liveConvId);
    const deadWakeByConvPath = agyWakeFilePath(deadConvId);
    const deadWakeByPidPath = agyWakeFilePath(deadWakeOnlyId);
    const liveWakePath = agyWakeFilePath(liveConvId);

    t.after(() => {
      for (const file of [
        deadConvPath,
        liveConvPath,
        deadWakeByConvPath,
        deadWakeByPidPath,
        liveWakePath,
      ]) {
        fs.rmSync(file, { force: true });
      }
    });

    fs.writeFileSync(
      deadWakeByConvPath,
      "ANTIGRAVITY_LS_ADDRESS=localhost:54321\nANTIGRAVITY_CSRF_TOKEN=tok\n",
      { mode: 0o600 },
    );
    fs.writeFileSync(
      deadConvPath,
      JSON.stringify({
        socketPath: agyControlSocketPath(expiredPid),
        lsPid: expiredPid,
        mcpPid: expiredPid,
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      deadWakeByPidPath,
      `ANTIGRAVITY_LS_ADDRESS=localhost:54322\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${expiredPid}\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      liveConvPath,
      JSON.stringify({
        socketPath: agyControlSocketPath(process.pid),
        lsPid: process.pid,
        mcpPid: process.pid,
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      liveWakePath,
      `ANTIGRAVITY_LS_ADDRESS=localhost:54323\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${process.pid}\n`,
      { mode: 0o600 },
    );

    pruneStaleAgyFiles();

    assert.equal(fs.existsSync(deadConvPath), false, "dead conv index pruned");
    assert.equal(
      fs.existsSync(deadWakeByConvPath),
      false,
      "dead wake file matching dead LS pruned",
    );
    assert.equal(fs.existsSync(deadWakeByPidPath), false, "dead wake file with dead PID pruned");
    assert.equal(fs.existsSync(liveConvPath), true, "live conv index preserved");
    assert.equal(fs.existsSync(liveWakePath), true, "live wake file preserved");
  },
);

nodeIt("prunes pre-boot wake files only without a live owner", (t) => {
  fs.mkdirSync(agyWakeDir(), { recursive: true, mode: 0o700 });
  const expired = agyWakeFilePath("prior-boot");
  const current = agyWakeFilePath("current-boot");
  const indexed = agyWakeFilePath("indexed-live");
  const liveIndex = agyConversationIndexPath("indexed-live");
  const byPid = agyWakeFilePath("pid-live");
  const link = agyWakeFilePath("linked-wake");
  const unrelated = path.join(agyWakeDir(), ".env");
  t.after(() => {
    for (const file of [expired, current, indexed, liveIndex, byPid, link, unrelated]) {
      fs.rmSync(file, { force: true });
    }
  });
  for (const file of [expired, current, indexed, unrelated]) {
    fs.writeFileSync(file, "no PID\n", { mode: 0o600 });
  }
  fs.mkdirSync(agyStateDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    liveIndex,
    JSON.stringify({
      socketPath: agyControlSocketPath(process.pid),
      lsPid: process.pid,
      mcpPid: process.pid,
    }),
    {
      mode: 0o600,
    },
  );
  fs.writeFileSync(byPid, `ANTIGRAVITY_LS_PID=${process.pid}\n`, { mode: 0o600 });
  fs.symlinkSync(unrelated, link);
  fs.utimesSync(current, 1, 1);
  pruneStaleAgyFiles();
  assert.equal(fs.existsSync(current), true, "current inode with preserved old mtime");

  // Move boot past the real filesystem timestamps, then refresh just one wake file.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + (os.uptime() + 60) * 1000 });
  fs.utimesSync(current, new Date(), new Date());
  pruneStaleAgyFiles();
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(byPid), true, "a live PID takes precedence over inferred age");
  assert.equal(fs.existsSync(indexed), true, "a live language server takes precedence");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.existsSync(unrelated), true);
});

nodeIt(
  "pruneStaleAgyFiles rejects non-decimal wake PIDs and keeps live-PID wake files despite dead conv index",
  async (t) => {
    const dead = await deadPid();
    const stateDir = agyStateDir();
    const wakeDir = agyWakeDir();
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(wakeDir, { recursive: true, mode: 0o700 });

    // Live PID wake file alongside a dead conversation index with newer mtime must survive.
    const liveConvId = "live-wake-dead-idx";
    const liveConvPath = agyConversationIndexPath(liveConvId);
    const liveWakePath = agyWakeFilePath(liveConvId);
    t.after(() => {
      fs.rmSync(liveConvPath, { force: true });
      fs.rmSync(liveWakePath, { force: true });
    });
    fs.writeFileSync(
      liveWakePath,
      `ANTIGRAVITY_LS_ADDRESS=localhost:54399\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${process.pid}\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      liveConvPath,
      JSON.stringify({ socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: dead }),
      { mode: 0o600 },
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(liveConvPath, future, future);

    // Non-decimal PIDs (hex, scientific, signed) must not be treated as live PIDs.
    const hexConvId = "nondecimal-pid-wake";
    const hexConvPath = agyConversationIndexPath(hexConvId);
    const hexWakePath = agyWakeFilePath(hexConvId);
    t.after(() => {
      fs.rmSync(hexConvPath, { force: true });
      fs.rmSync(hexWakePath, { force: true });
    });
    fs.writeFileSync(hexWakePath, `ANTIGRAVITY_LS_PID=0x${process.pid.toString(16)}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(
      hexConvPath,
      JSON.stringify({ socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: dead }),
      { mode: 0o600 },
    );
    fs.utimesSync(hexConvPath, future, future);

    pruneStaleAgyFiles();

    assert.equal(fs.existsSync(liveConvPath), false, "dead conv index is pruned");
    assert.equal(fs.existsSync(liveWakePath), true, "live-PID wake file survives dead conv index");
    assert.equal(
      fs.existsSync(hexWakePath),
      false,
      "hex PID is ignored so stale wake file is pruned via dead conv index",
    );

    // writeConversationIndex cleans up its temp file when rename fails.
    const dirCollisionId = "rename-fail-conv";
    const targetAsDir = agyConversationIndexPath(dirCollisionId);
    fs.mkdirSync(targetAsDir, { recursive: true });
    t.after(() => fs.rmSync(targetAsDir, { recursive: true, force: true }));
    assert.throws(() =>
      writeConversationIndex(dirCollisionId, {
        socketPath: agyControlSocketPath(process.pid),
        lsPid: process.pid,
        mcpPid: process.pid,
      }),
    );
    const leftoverTemps = fs
      .readdirSync(stateDir)
      .filter((name) => name.startsWith(`.conv-${dirCollisionId}.`));
    assert.deepEqual(leftoverTemps, []);
  },
);
