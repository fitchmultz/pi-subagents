import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter, once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest, type TestContext } from "node:test";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { isSpawnClaimActive } from "../../src/pi-intercom/broker/spawn-claim.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  ensureBrokerReady,
  isBrokerRunning,
  spawnBrokerIfNeeded,
} from "../../src/pi-intercom/broker/spawn.ts";
import { array, assertDefined, json, numberValue, record, text } from "../support/assertions.ts";
import { deferCleanup, killIfPresent, removeTempDir } from "../support/cleanup.ts";
import type { LastMessageQuery, Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";

const entry = "src/pi-intercom/broker/broker.ts";
const runNode = promisify(execFile);

async function checkoutBuild() {
  const root = process.cwd();
  const version = text(json(readFileSync("package.json", "utf8")).version);
  if (!existsSync(".git")) {
    return { root, version };
  }
  const commit = (await runNode("git", ["rev-parse", "HEAD"])).stdout.trim();
  return { root, version, commit };
}

function release(t: TestContext, version: string, commit?: string): string {
  const dir = mkdtempSync(path.join(text(process.env.HOME), "broker-release-"));
  deferCleanup(t, () => removeTempDir(dir));
  let root = dir;
  if (commit !== undefined) {
    const staged = path.join(dir, `git-${version}-${commit}-20261220`);
    root = path.join(staged, "package");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(staged, ".git-commit"), `${commit}\n`);
  }
  cpSync("src", path.join(root, "src"), { recursive: true });
  symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", version }));
  return path.join(root, entry);
}

function pidPath(): string {
  return path.join(path.dirname(prepareBrokerSocketPath()), "broker.pid");
}

function stopReplacement(t: TestContext, pid: number): void {
  deferCleanup(t, async () => {
    process.kill(pid, "SIGTERM");
    await waitFor(() => !existsSync(pidPath()), "replacement broker shutdown");
  });
}

async function parkedPair(t: TestContext) {
  const root = "main-upgrade";
  const id = "child-upgrade";
  const main = new IntercomClient({ sendTimeoutMs: 12000 });
  const child = new IntercomClient();
  deferCleanup(t, async () => {
    await Promise.all([main.disconnect(), child.disconnect()]);
  });
  const session = { cwd: process.cwd(), model: "test", rootSessionId: root };
  const registration = { ...session, parentSessionId: root };
  await main.connect(session, root);
  await child.connect(registration, id);
  assert.equal(await child.park(), true);
  await child.disconnect();
  return {
    reconnectMain: async () => {
      await main.disconnect();
      await main.connect(session, root);
    },
    queue: async () => {
      const receipt = await main.send(id, { text: "retained mail" });
      assert.equal(receipt.queued, true);
      return receipt.id;
    },
    resume: async (expected: string) => {
      const received: unknown[] = [];
      child.on("message", (_sender: unknown, message: unknown) =>
        received.push(record(message).id),
      );
      await child.connect(registration, id);
      await child.listSessions(); // All retained messages precede this response.
      assert.deepEqual(received, [expected]);
      await child.disconnect();
    },
  };
}

function preloadFlags(script: string): string[] {
  return ["--import", `data:text/javascript,${encodeURIComponent(script)}`];
}

function encodedFrame(...messages: readonly unknown[]): Buffer {
  return Buffer.concat(
    messages.map((message) => {
      const payload = Buffer.from(JSON.stringify(message), "utf8");
      const frame = Buffer.allocUnsafe(4 + payload.length);
      frame.writeUInt32BE(payload.length, 0);
      payload.copy(frame, 4);
      return frame;
    }),
  );
}

function observeContendedClaim(marker: string): string {
  return `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const open = fs.openSync; fs.openSync = (...args) => {
      try {return open(...args)} catch (e) {
        if (String(args[0]).endsWith('/broker.spawn.lock') && e.code === 'EEXIST') fs.writeFileSync(${JSON.stringify(marker)}, '');
        throw e;
      }
    }; syncBuiltinESMExports();`;
}

async function brokerGate(t: TestContext, name: string) {
  const marker = path.join(text(process.env.PI_CODING_AGENT_DIR), name);
  const fifo = `${marker}.fifo`;
  await runNode("mkfifo", [fifo]);
  let resumed = false;
  deferCleanup(t, () => {
    if (!resumed && existsSync(marker)) {
      killIfPresent(Number(readFileSync(marker, "utf8")));
    }
  });
  return {
    marker,
    pause: `fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      fs.readFileSync(${JSON.stringify(fifo)});`,
    reached: () => waitFor(() => existsSync(marker), name),
    resume: () => {
      writeFileSync(fifo, "resume");
      resumed = true;
    },
  };
}

function configuredUpgrade(args: string[], preload: string) {
  const configDir = path.join(text(process.env.PI_CODING_AGENT_DIR), "intercom");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ brokerArgs: args }));
  const upgrade = runNode(process.execPath, [...preloadFlags(preload), entry, "--upgrade"], {
    timeout: 12_000,
    killSignal: "SIGKILL",
  });
  void upgrade.catch(() => undefined);
  return upgrade;
}

function observeClaimRead(lock: string, condition: string, pause: string): string {
  return `const open = fs.openSync;
    fs.openSync = (...args) => {
      if (args[0] === ${JSON.stringify(lock)} && (${condition})) { ${pause} }
      return open(...args);
    }; syncBuiltinESMExports();`;
}

function beforeCandidateFrame(frame: "ready_to_commit" | "publication_ack", action: string) {
  return `import { Socket } from 'node:net';
    const write = Socket.prototype.write;
    Socket.prototype.write = function(frame, ...args) {
      if (Buffer.isBuffer(frame) && frame.subarray(4).toString() === '{"type":"${frame}"}') {
        ${action}
      }
      return write.call(this, frame, ...args);
    };`;
}

// Suspend a real candidate after importing the snapshot, immediately before its commit request.
async function holdCandidate(
  t: TestContext,
  candidate: string,
  previous: { readonly pid?: number | undefined },
  recovery = "",
) {
  const preload = `${recovery}
    import { readFileSync, writeSync } from 'node:fs';
    ${beforeCandidateFrame("ready_to_commit", "writeSync(1, 'ready_to_commit\\n'); readFileSync(0);")}`;
  const child = spawn(
    process.execPath,
    [...preloadFlags(preload), candidate, "--replace-pid", String(previous.pid)],
    { detached: true, stdio: "pipe" },
  );
  deferCleanup(t, async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  });
  await waitForBrokerOutput(child, "ready_to_commit");
  return { child, exited: once(child, "exit"), resume: () => child.stdin.end() };
}

nodeTest("invalid replacement launcher fails fast without spawning a retry storm", async (t) => {
  isolatedAgent(t);
  await startBroker(t, release(t, "0.52.80"));
  const dir = text(process.env.PI_CODING_AGENT_DIR);
  const configDir = path.join(dir, "intercom");
  mkdirSync(configDir, { recursive: true });
  const counter = path.join(dir, "launch-count.txt");
  const wrapper = path.join(dir, "bad-launcher.mjs");
  writeFileSync(
    wrapper,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "1\\n");
process.exit(9);
`,
  );
  await assert.rejects(spawnBrokerIfNeeded(process.execPath, [wrapper]), /exited before takeover/);
  assert.equal(readFileSync(counter, "utf8").trim().split("\n").length, 2);
});

nodeTest("upgrade waits for a cold starter after the incumbent shuts down on idle", async (t) => {
  isolatedAgent(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  assertDefined(old.pid);
  const exited = once(old, "exit");
  const socket = prepareBrokerSocketPath();
  const lock = path.join(path.dirname(socket), "broker.spawn.lock");
  const attempts = path.join(text(process.env.PI_CODING_AGENT_DIR), "replace-attempts");
  const lost = `${attempts}.lost`;
  const losingLauncher = await brokerGate(t, "first replacement launch");
  const coldPublication = await brokerGate(t, "cold starter owns the claim");
  const claimRead = await brokerGate(t, "upgrader keeps checking the cold claim");
  const upgrade = configuredUpgrade(
    preloadFlags(`${observeContendedClaim(lost)}
      const first = !fs.existsSync(${JSON.stringify(attempts)});
      fs.appendFileSync(${JSON.stringify(attempts)}, process.argv.at(-1) + '\\n');
      if (first) { ${losingLauncher.pause} }`),
    `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      let reads = 0;
      ${observeClaimRead(lock, `fs.existsSync(${JSON.stringify(lost)}) && ++reads === 3`, claimRead.pause)}`,
  );
  await losingLauncher.reached();
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!existsSync(pidPath()));

  const cold = spawnBrokerIfNeeded(
    process.execPath,
    preloadFlags(`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(socket)}) { ${coldPublication.pause} }
        return rename(from, to);
      }; syncBuiltinESMExports();`),
  );
  void cold.catch(() => undefined);
  await coldPublication.reached();
  losingLauncher.resume();
  // Keep publication paused through another ownership check. A stale retry has
  // already launched (and lost) by the third claim read if the old PID was reused.
  await claimRead.reached();
  coldPublication.resume();
  await cold;
  const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  stopReplacement(t, pid);
  claimRead.resume();

  assert.deepEqual(json((await upgrade).stdout), {
    status: "upgraded",
    previousVersion: "0.52.80",
    ...(await checkoutBuild()),
    pid,
  });
  assert.equal(readFileSync(attempts, "utf8"), `${old.pid}\n`);
});

nodeTest(
  "a failed replacement rechecks the owner after a competitor releases the claim",
  async (t) => {
    isolatedAgent(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const exited = once(old, "exit");
    const file = pidPath();
    const lock = path.join(path.dirname(file), "broker.spawn.lock");
    const first = path.join(text(process.env.PI_CODING_AGENT_DIR), "failed-once");
    const losingLauncher = await brokerGate(t, "second replacement launch");
    const claimRead = await brokerGate(t, "losing launcher exited before claim read");
    const upgrade = configuredUpgrade(
      preloadFlags(`import fs from 'node:fs';
      if (!fs.existsSync(${JSON.stringify(first)})) {
        fs.writeFileSync(${JSON.stringify(first)}, '');
        process.exit(1);
      }
      ${losingLauncher.pause}`),
      `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      import {ChildProcess} from 'node:child_process';
      let failures = 0;
      const emit = ChildProcess.prototype.emit;
      ChildProcess.prototype.emit = function (event, ...args) {
        if (event === 'exit' && args[0] === 1 && this.spawnargs.includes('--replace-pid')) failures++;
        return emit.call(this, event, ...args);
      };
      ${observeClaimRead(lock, "failures === 2", `failures++; ${claimRead.pause}`)}`,
    );
    await losingLauncher.reached();
    const winner = await holdCandidate(t, entry, old);
    losingLauncher.resume();
    await claimRead.reached();
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), old.pid);
    assert.ok(existsSync(lock));
    winner.resume();
    deferCleanup(t, async () => {
      winner.child.kill("SIGTERM");
      await winner.exited;
    });
    assert.deepEqual(await exited, [0, null]);
    await waitFor(() => !existsSync(lock), "winning candidate released the claim");
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), winner.child.pid);
    claimRead.resume();

    assert.deepEqual(json((await upgrade).stdout), {
      status: "upgraded",
      previousVersion: "0.52.80",
      ...(await checkoutBuild()),
      pid: winner.child.pid,
    });
  },
);

nodeTest("automatic startup cold-spawns when the incumbent shuts down on idle", async (t) => {
  isolatedAgent(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const exited = once(old, "exit");
  const replacement = await brokerGate(t, "replacement launch before idle shutdown");
  const starting = spawnBrokerIfNeeded(
    process.execPath,
    preloadFlags(`import fs from 'node:fs';
      if (process.argv.includes('--replace-pid')) { ${replacement.pause} }`),
  );
  void starting.catch(() => undefined);
  await replacement.reached();
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!existsSync(pidPath()));
  replacement.resume();

  await starting;
  const owner = readFileSync(pidPath(), "utf8");
  const pid = Number.parseInt(owner, 10);
  stopReplacement(t, pid);
  assert.notEqual(pid, old.pid);
  assert.ok(await isBrokerRunning());
  const version = text(json(readFileSync("package.json", "utf8")).version);
  assert.equal(owner.trimEnd().split("\n").at(-1), `version ${version}`);
});

nodeTest("zombie incumbent death after snapshot preserves parked mail", async (t) => {
  isolatedAgent(t);
  // Forward the broker's own readiness signal and let the parent reap it even
  // when setup fails before we can stop the parent and kill the incumbent.
  const parent = await startBroker(t, release(t, "0.52.80"), [
    "--input-type=module",
    "-e",
    `import { spawn } from "node:child_process";
     const child = spawn(process.execPath, [process.argv[1]], { detached: true, stdio: "inherit" });
     process.on("SIGTERM", () => child.kill("SIGKILL"));`,
  ]);
  const oldPid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
  assert.ok(oldPid > 0);
  const peers = await parkedPair(t);
  const mail = await peers.queue();
  const candidate = await holdCandidate(t, entry, { pid: oldPid });
  deferCleanup(t, () => {
    parent.kill("SIGCONT");
  });
  parent.kill("SIGSTOP");
  process.kill(oldPid, "SIGKILL");
  await waitFor(() => isChildProcessZombie(oldPid), "incumbent became a zombie");
  candidate.resume();
  await waitFor(
    () => Number.parseInt(readFileSync(pidPath(), "utf8"), 10) === candidate.child.pid,
    "candidate published after zombie incumbent exit",
  );
  assertDefined(candidate.child.pid);
  stopReplacement(t, candidate.child.pid);
  await peers.resume(mail);
});

for (const role of ["observing", "initiating"]) {
  nodeTest(`${role} upgrade recovers after delayed publication_ack rollback`, async (t) => {
    isolatedAgent(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const candidate = await brokerGate(t, "candidate paused before publication_ack");
    const paused = `fs.existsSync(${JSON.stringify(candidate.marker)})`;
    const crashOnce = `if (!${paused}) {
      ${candidate.pause}
      process.kill(process.pid, 'SIGKILL');
    }`;
    const flags = preloadFlags(`import fs from 'node:fs';
      ${beforeCandidateFrame("publication_ack", crashOnce)}`);
    if (role === "observing") {
      const child = spawn(process.execPath, [...flags, entry, "--replace-pid", String(old.pid)], {
        detached: true,
        stdio: "ignore",
      });
      const exited = once(child, "exit");
      deferCleanup(t, async () => {
        child.kill("SIGKILL");
        await exited;
      });
      await candidate.reached();
    }
    const file = pidPath();
    const lock = path.join(path.dirname(file), "broker.spawn.lock");
    const claimRead = await brokerGate(t, "upgrader observed the active publication claim");
    const upgrade = configuredUpgrade(
      flags,
      `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      let reads = 0;
      ${observeClaimRead(lock, `${paused} && ++reads === 2`, claimRead.pause)}`,
    );
    await claimRead.reached();
    const candidatePid = Number(readFileSync(candidate.marker, "utf8"));
    assert.equal(Number.parseInt(readFileSync(file, "utf8"), 10), candidatePid);
    // Delay the incumbent's EOF handler and expose an incomplete PID record until rollback.
    old.kill("SIGSTOP");
    try {
      candidate.resume();
      await waitFor(() => !isSpawnClaimActive(lock), "candidate exited before publication_ack");
      writeFileSync(file, "");
      claimRead.resume();
      await delay(400);
      assert.equal(readFileSync(file, "utf8"), "");
    } finally {
      old.kill("SIGCONT");
    }
    const receipt = json((await upgrade).stdout);
    assert.equal(receipt.status, "upgraded");
    assert.notEqual(receipt.pid, old.pid);
    assert.notEqual(receipt.pid, candidatePid);
    stopReplacement(t, numberValue(receipt.pid));
  });
}

for (const failure of ["timeout", "crash"] as const) {
  nodeTest(
    `candidate ${failure} before commit preserves both old endpoints and accepted mail`,
    async (t) => {
      isolatedAgent(t);
      const old = await startBroker(t, release(t, "0.52.80"));
      const peers = await parkedPair(t);
      const file = pidPath();
      const endpoints = [file, prepareBrokerSocketPath()];
      const before = endpoints.map((p) => statSync(p).ino);
      const candidate = await holdCandidate(t, entry, old);
      if (failure === "crash") {
        candidate.child.kill("SIGKILL");
      }
      const mail = await peers.queue(); // Only the resumed incumbent can acknowledge.
      if (failure === "timeout") {
        candidate.resume();
      }
      assert.deepEqual(await candidate.exited, failure === "crash" ? [null, "SIGKILL"] : [1, null]);
      assert.deepEqual(
        endpoints.map((p) => statSync(p).ino),
        before,
      );
      await peers.resume(mail);
    },
  );
}

for (const failure of [
  "incumbent death",
  ...(process.platform === "android"
    ? [
        "incumbent death with staged socket",
        "incumbent death with staged PID",
        "incumbent death with orphan exchanging staged socket",
        "incumbent death with orphan exchanging staged PID",
      ]
    : []),
  "candidate death",
  "candidate death before PID rename",
  "rename failure",
] as const) {
  nodeTest(`${failure} at listener switch preserves acknowledged parked mail`, async (t) => {
    isolatedAgent(t);
    const file = pidPath();
    const socket = prepareBrokerSocketPath();
    const marker = path.join(text(process.env.PI_CODING_AGENT_DIR), "switch");
    const gate = `${marker}.fifo`;
    await runNode("mkfifo", [gate]);
    const orphan = failure.includes("orphan");
    const finished = `${gate}.finished`;
    if (orphan) {
      await runNode("mkfifo", [finished]);
    }
    const pause = `
      const marker = ${JSON.stringify(marker)};
      fs.writeFileSync(marker + '.tmp', fs.readFileSync(${JSON.stringify(file)}));
      fs.renameSync(marker + '.tmp', marker);
      fs.readFileSync(${JSON.stringify(gate)});`;
    const preload = `import fs from 'node:fs'; import child from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      function publish(to, perform) {
        const atPid = ${JSON.stringify(failure === "candidate death before PID rename" || failure.endsWith("staged PID"))};
        if (to !== (atPid ? ${JSON.stringify(file)} : ${JSON.stringify(socket)})) return perform();
        if (!atPid && ${JSON.stringify(failure !== "rename failure" && !failure.endsWith("staged socket"))}) perform();
        ${pause}
        if (atPid) perform();
        if (${JSON.stringify(failure)} === 'rename failure') throw new Error('socket rename failed');
      }
      if (process.platform === 'android') {
        const exec = child.execFileSync;
        child.execFileSync = (cmd, args, ...rest) => {
          const perform = () => exec(cmd, args, ...rest);
          if (${JSON.stringify(orphan)} && args?.includes('--exchange') &&
              args.at(-1) === ${JSON.stringify(failure.endsWith("PID") ? file : socket)}) {
            // The helper outlives its broker. Hold it just before the exchange.
            return exec('timeout', ['15', process.execPath, '-e', ${JSON.stringify(`
              const fs = require('node:fs');
              ${pause}
              const result = require('node:child_process').spawnSync(process.argv[1], process.argv.slice(2));
              fs.writeFileSync(${JSON.stringify(finished)}, String(result.status));
            `)}, cmd, ...args]);
          }
          return args?.includes('--exchange') ? publish(args.at(-1), perform) : perform();
        };
      } else {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          const perform = () => rename(from, to);
          return from.endsWith('.' + process.pid + '.tmp') || from.endsWith('/c' + process.pid)
            ? perform() : publish(to, perform);
        };
      }
      syncBuiltinESMExports();`;
    const old = await startBroker(t, release(t, "0.52.80"), [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
    ]);
    const before = [file, socket].map((p) => statSync(p).ino);
    const peers = await parkedPair(t);
    const mail = await peers.queue();
    // Finish the exchange between the recovering candidate's inode check and rename.
    assertDefined(old.pid);
    const recovery = orphan
      ? `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from.endsWith('/c${old.pid}') || from.endsWith('.${old.pid}.tmp')) {
          fs.writeFileSync(${JSON.stringify(gate)}, 'exchange');
          if (fs.readFileSync(${JSON.stringify(finished)}, 'utf8') !== '0') throw new Error('exchange failed');
        }
        return rename(from, to);
      }; syncBuiltinESMExports();`
      : "";
    const candidate = await holdCandidate(t, entry, old, recovery);
    candidate.resume();
    await waitFor(() => existsSync(marker), "incumbent reached the socket rename");
    assert.equal(Number.parseInt(readFileSync(marker, "utf8"), 10), old.pid);
    if (failure.startsWith("incumbent death")) {
      const contended = `${marker}.contended`;
      const statusObserved = `import fs from 'node:fs'; import {Socket} from 'node:net';
        const write = Socket.prototype.write;
        Socket.prototype.write = function(frame, ...args) {
          if (Buffer.isBuffer(frame) && frame.subarray(4).toString() === '{"type":"broker_status"}') {
            fs.writeFileSync(${JSON.stringify(contended)}, '');
          }
          return write.call(this, frame, ...args);
        };`;
      const cli = runNode(process.execPath, [entry, "--upgrade"], {
        env: {
          ...process.env,
          NODE_OPTIONS: preloadFlags(statusObserved).join("="),
        },
      });
      await waitFor(
        () => existsSync(contended),
        "concurrent --upgrade observed the uncommitted listener before waiting",
      );
      const exited = once(old, "exit");
      old.kill("SIGKILL");
      await exited;
      await waitFor(
        () => Number.parseInt(readFileSync(file, "utf8"), 10) === candidate.child.pid,
        "candidate finished the interrupted publication",
      );
      const receipt = json((await cli).stdout);
      assert.equal(receipt.status, "upgraded");
      assert.equal(receipt.pid, candidate.child.pid);
    } else {
      if (failure.startsWith("candidate death")) {
        candidate.child.kill("SIGKILL");
        await candidate.exited;
      }
      writeFileSync(gate, "resume");
      await candidate.exited;
      await waitFor(
        () => statSync(socket).ino === before[1] && statSync(file).ino === before[0],
        "incumbent restored its listener and PID file",
      );
    }
    await peers.resume(mail);
    if (failure.startsWith("incumbent death")) {
      candidate.child.kill("SIGTERM");
      await candidate.exited;
    }
  });
}

for (const [cause, expected] of [
  ["timeout", /broker status timed out/i],
  ["close", /closed before reporting.*build/i],
] as const) {
  nodeTest(`a broker status ${cause} does not launch a same-commit replacement`, async (t) => {
    isolatedAgent(t);
    const version = text(json(readFileSync("package.json", "utf8")).version);
    const script = release(t, version, "a".repeat(40));
    const marker = path.join(text(process.env.PI_CODING_AGENT_DIR), "replacement-attempt");
    const config = path.join(text(process.env.PI_CODING_AGENT_DIR), "intercom");
    mkdirSync(config);
    writeFileSync(
      path.join(config, "config.json"),
      JSON.stringify({
        brokerArgs: preloadFlags(
          `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'started')`,
        ),
      }),
    );
    const old = await startBroker(
      t,
      script,
      preloadFlags(`import {Socket} from 'node:net';
      const emit = Socket.prototype.emit;
      Socket.prototype.emit = function(event, frame, ...args) {
        if (event === 'data' && Buffer.isBuffer(frame) && frame.subarray(4).toString() === '{"type":"broker_status"}') {
          ${cause === "close" ? "this.destroy();" : ""}
          return true;
        }
        return emit.call(this, event, frame, ...args);
      };`),
    );
    await assert.rejects(runNode(process.execPath, [script, "--upgrade"]), expected);
    assert.equal(existsSync(marker), false);
    assert.equal(Number.parseInt(readFileSync(pidPath(), "utf8"), 10), old.pid);
  });
}

for (const upgrade of [false, true]) {
  nodeTest(
    `the incumbent refuses a same-version ${upgrade ? "same-commit upgrade" : "different commit without explicit intent"}`,
    async (t) => {
      isolatedAgent(t);
      const version = text(json(readFileSync("package.json", "utf8")).version);
      await startBroker(t, release(t, version, "a".repeat(40)));
      const socket = net.connect(prepareBrokerSocketPath());
      deferCleanup(t, () => {
        socket.destroy();
      });
      await once(socket, "connect");
      let bytes = 0;
      socket.on("data", (frame: Buffer) => {
        bytes += frame.length;
      });
      const closed = once(socket, "close");
      writeMessage(socket, {
        type: "prepare_upgrade",
        version,
        commit: (upgrade ? "a" : "b").repeat(40),
        upgrade,
        pid: process.pid,
        socketPath: path.join(path.dirname(pidPath()), `c${process.pid}`),
        pidTempPath: `${pidPath()}.${process.pid}.tmp`,
      });
      await closed;
      assert.equal(bytes, 0, "incumbent must not send a prepared snapshot");
    },
  );
}

for (const previous of ["a".repeat(40), undefined]) {
  nodeTest(
    `explicit same-version upgrade preserves mail from a ${previous === undefined ? "commitless" : "different Git"} build`,
    async (t) => {
      isolatedAgent(t);
      const version = text(json(readFileSync("package.json", "utf8")).version);
      const incumbent = release(t, version);
      const marker = path.resolve(path.dirname(incumbent), "../../../.git-commit");
      if (previous !== undefined) {
        writeFileSync(marker, `${previous}\n`);
      }
      const old = await startBroker(t, incumbent);
      const exited = once(old, "exit");
      const peers = await parkedPair(t);
      const mail = await peers.queue();
      const commit = "b".repeat(40);
      // An install on disk can change while the incumbent is still serving its original build.
      writeFileSync(marker, `${commit}\n`);
      const candidate = release(t, version, commit);
      const root = realpathSync(path.resolve(path.dirname(candidate), "../../.."));
      const upgrade = async (script: string) =>
        json((await runNode(process.execPath, [script, "--upgrade"])).stdout);
      const receipt = await upgrade(candidate);
      const pid = numberValue(receipt.pid);
      assert.notEqual(pid, old.pid);
      stopReplacement(t, pid);
      assert.deepEqual(await exited, [0, null]);
      const build = { previousVersion: version, version, commit, root, pid };
      assert.deepEqual(receipt, { status: "upgraded", ...build });
      // Keep the replacement in use while checking multiple subsequent launchers.
      await peers.reconnectMain();
      await peers.resume(mail);

      // Neither an old session nor a commitless npm launcher should undo the rollout.
      assert.equal(await ensureBrokerReady(process.execPath, []), false);
      const current = { status: "up-to-date", ...build };
      assert.deepEqual(await upgrade(candidate), current);
      assert.deepEqual(await upgrade(release(t, version)), current);
      assert.deepEqual(await upgrade(release(t, "0.52.80", "c".repeat(40))), current);
    },
  );
}

nodeTest(
  "in-place upgrade preserves orphaned parked-child TTL and schedules its sweep",
  async (t) => {
    isolatedAgent(t);
    const skew = 11 * 60_000;
    await startBroker(
      t,
      release(t, "0.52.80"),
      preloadFlags(`const realNow = Date.now; Date.now = () => realNow() - ${skew};`),
    );
    const main = new IntercomClient();
    const child = new IntercomClient();
    const observer = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([main.disconnect(), child.disconnect(), observer.disconnect()]);
    });
    for (const client of [main, child, observer]) {
      client.on("error", () => undefined);
    }
    const root = "orphan-upgrade-root";
    const base = { cwd: process.cwd(), model: "fixture", rootSessionId: root };
    await main.connect({ ...base, name: "orphan-main" }, root);
    await observer.connect(
      { ...base, name: "observer-child", parentSessionId: root },
      "observer-child",
    );
    await child.connect({ ...base, name: "orphan-child", parentSessionId: root }, "orphan-child");
    assert.equal(await child.park(), true);
    await child.disconnect();
    const mainLeft = once(observer, "session_left");
    await main.disconnect();
    assert.deepEqual(await mainLeft, [root]);
    assert.equal(await ensureBrokerReady(process.execPath, []), true);
    const replacementPid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
    stopReplacement(t, replacementPid);
    const returned = new IntercomClient();
    deferCleanup(t, () => returned.disconnect());
    returned.on("error", () => undefined);
    await returned.connect(
      { ...base, name: "returned-child", parentSessionId: root },
      "returned-child",
    );
    const ids = (await returned.listSessions()).map((session) => session.id);
    assert.equal(ids.includes("orphan-child"), false);
  },
);

nodeTest("a socket registering on the frozen listener is redirected at commit", async (t) => {
  isolatedAgent(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const candidate = await holdCandidate(t, entry, old);
  const socket = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    socket.destroy();
  });
  await once(socket, "connect");
  const reply = Promise.withResolvers<unknown>();
  socket.on("data", createMessageReader(reply.resolve, reply.reject));
  socket.once("close", () => reply.reject(new Error("Closed before redirect")));
  writeMessage(socket, { type: "register", session: { cwd: process.cwd(), model: "frozen" } });
  candidate.resume();
  assert.deepEqual(await reply.promise, { type: "reconnect" });
  const client = new IntercomClient();
  try {
    await client.connect({ cwd: process.cwd(), model: "redirected" });
    assert.equal(client.brokerVersion, json(readFileSync("package.json", "utf8")).version);
  } finally {
    await client.disconnect();
  }
  assertDefined(candidate.child.pid);
  stopReplacement(t, candidate.child.pid);
});

nodeTest(
  "competing version upgrades preserve Node flags and converge on the newest owner",
  async (t) => {
    isolatedAgent(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const intermediate = await holdCandidate(t, release(t, "0.52.81"), old);
    const dir = text(process.env.PI_CODING_AGENT_DIR);
    const flag = "--max-old-space-size=256";
    const preload = `import {writeFileSync} from "node:fs";
    writeFileSync(${JSON.stringify(path.join(dir, "candidate-"))} + process.pid, JSON.stringify(process.execArgv));
    process.on("exit", code => { if (code !== 0) writeFileSync(${JSON.stringify(path.join(dir, "lost-claim"))}, ""); });`;
    const observed = path.join(dir, "newest-observed-claim");
    const claimObserved = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const open = fs.openSync; fs.openSync = (...args) => {
        if (String(args[0]).endsWith('/broker.spawn.lock')) fs.writeFileSync(${JSON.stringify(observed)}, '');
        return open(...args);
      }; syncBuiltinESMExports();`;
    const upgrading = runNode(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { spawnBrokerIfNeeded } from ${JSON.stringify(pathToFileURL(path.resolve("src/pi-intercom/broker/spawn.ts")).href)};
        await spawnBrokerIfNeeded(process.execPath, ${JSON.stringify([flag, ...preloadFlags(preload)])});`,
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: preloadFlags(claimObserved).join("="),
        },
        timeout: 12_000,
      },
    );
    await waitFor(
      () => existsSync(observed),
      "newest upgrade observed the intermediate owner's spawn claim",
    );
    assert.equal(existsSync(path.join(dir, "lost-claim")), false);
    intermediate.resume();
    await upgrading;
    assert.deepEqual(await intermediate.exited, [0, null]);
    assert.equal(existsSync(path.join(dir, "lost-claim")), false);
    const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
    stopReplacement(t, pid);
    assert.ok(
      array(JSON.parse(readFileSync(path.join(dir, `candidate-${pid}`), "utf8"))).includes(flag),
    );
    const client = new IntercomClient();
    try {
      await client.connect({ cwd: dir, model: "test" });
      assert.equal(client.brokerVersion, json(readFileSync("package.json", "utf8")).version);
    } finally {
      await client.disconnect();
    }
  },
);

nodeTest(
  "custom brokerCommand warns on older versioned broker and --upgrade honors config brokerArgs",
  async (t) => {
    isolatedAgent(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const exited = once(old, "exit");
    const dir = text(process.env.PI_CODING_AGENT_DIR);
    const marker = path.join(dir, "upgrade-arg.marker");
    const configDir = path.join(dir, "intercom");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        brokerArgs: preloadFlags(
          `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
        ),
      }),
    );
    const warnings: Array<string | undefined> = [];
    await spawnBrokerIfNeeded("node", [], (message) => warnings.push(message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /automatic in-place upgrade is disabled/);
    assert.equal(Number.parseInt(readFileSync(pidPath(), "utf8"), 10), old.pid);

    const receipt = await runNode(process.execPath, [entry, "--upgrade"]);
    const parsed = json(receipt.stdout);
    assert.equal(parsed.status, "upgraded");
    await exited;
    const pid = Number.parseInt(readFileSync(pidPath(), "utf8"), 10);
    stopReplacement(t, pid);
    assert.equal(readFileSync(marker, "utf8"), String(pid));

    const cleared: Array<string | undefined> = [];
    await spawnBrokerIfNeeded("node", [], (message) => cleared.push(message));
    assert.deepEqual(cleared, [undefined]);
  },
);

for (const uncertainty of ["version", "identity"] as const) {
  nodeTest(
    `automatic upgrade keeps the running broker when ${uncertainty} is uncertain`,
    async (t) => {
      isolatedAgent(t);
      const old = await startBroker(t, release(t, "0.52.80"));
      writeFileSync(
        pidPath(),
        uncertainty === "version"
          ? `${String(old.pid)}\nversion invalid\n`
          : `${String(old.pid)}\nversion 0.52.80\n`,
      );
      const warnings: Array<string | undefined> = [];
      assert.equal(
        await ensureBrokerReady(process.execPath, [], (message) => warnings.push(message)),
        false,
      );
      assert.equal(warnings.length, 1);
      assert.doesNotMatch(warnings[0] ?? "", /--upgrade/);
      assert.match(warnings[0] ?? "", /The current broker keeps running/);
      assert.match(warnings[0] ?? "", /the new version can start once the current broker exits/);
      assert.match(
        warnings[0] ?? "",
        uncertainty === "version"
          ? /Invalid broker version record/
          : /has no verified native identity/,
      );
      assert.equal(old.exitCode, null);
    },
  );
}

nodeTest("a newer cold starter waits for PID publication and upgrades the winner", async (t) => {
  isolatedAgent(t);
  const dir = text(process.env.PI_CODING_AGENT_DIR);
  const marker = path.join(dir, "publication");
  const lost = path.join(dir, "lost-claim");
  const socketGate = path.join(dir, "socket.fifo");
  const pidGate = path.join(dir, "pid.fifo");
  await runNode("mkfifo", [socketGate, pidGate]);
  const file = pidPath();
  const socket = prepareBrokerSocketPath();
  const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to !== ${JSON.stringify(socket)} || !from.endsWith('/c' + process.pid)) return rename(from, to);
      fs.writeFileSync(${JSON.stringify(marker)}, '');
      fs.readFileSync(${JSON.stringify(socketGate)});
      rename(from, to);
      fs.readFileSync(${JSON.stringify(pidGate)});
    }; syncBuiltinESMExports();`;
  const startup = startBroker(t, release(t, "0.52.80"), preloadFlags(preload));
  await waitFor(() => existsSync(marker), "older starter owns claim before publication");
  const contender = spawnBrokerIfNeeded(
    process.execPath,
    preloadFlags(observeContendedClaim(lost)),
  );
  await waitFor(() => existsSync(lost), "newer cold starter lost the claim");
  writeFileSync(socketGate, "resume");
  await waitFor(() => existsSync(socket), "listener switch before PID publication");
  const observed = path.join(dir, "observed-unpublished");
  const probe = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const open = fs.openSync; fs.openSync = (...args) => { try { return open(...args); } catch(e) {
      if (args[0] === ${JSON.stringify(file)} && e.code === 'ENOENT') fs.writeFileSync(${JSON.stringify(observed)}, ''); throw e;
    } }; syncBuiltinESMExports();`;
  const waiter = runNode(process.execPath, [
    ...preloadFlags(probe),
    "--input-type=module",
    "-e",
    `import {waitForBroker} from './src/pi-intercom/broker/spawn.ts'; import {readFileSync} from 'node:fs'; await waitForBroker(); console.log(readFileSync(${JSON.stringify(file)}, 'utf8'));`,
  ]);
  await waitFor(() => existsSync(observed), "waiter checked the unpublished PID after connecting");
  writeFileSync(pidGate, "resume");
  const old = await startup;
  const exited = once(old, "exit");
  assert.match((await waiter).stdout, /^\d+\n/);
  await contender;
  const owner = readFileSync(file, "utf8");
  stopReplacement(t, Number.parseInt(owner, 10));
  assert.deepEqual(await exited, [0, null]);
  assert.ok(
    owner.includes(`version ${text(json(readFileSync("package.json", "utf8")).version)}\n`),
  );
});

function isolatedAgent(t: TestContext): void {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousRuntime = text(process.env.PI_INTERCOM_RUNTIME_DIR);
  const directory = mkdtempSync(path.join(text(process.env.HOME), "broker-"));
  const runtime = mkdtempSync(path.join(path.dirname(previousRuntime), "i"));
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.PI_INTERCOM_RUNTIME_DIR = runtime;
  deferCleanup(t, () => {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    process.env.PI_INTERCOM_RUNTIME_DIR = previousRuntime;
    removeTempDir(runtime);
    removeTempDir(directory);
  });
}

async function waitForBrokerOutput(child: ChildProcess, expected: string): Promise<void> {
  let stdout = "";
  let stderr = "";
  let failure: Error | undefined;
  const onStdout = (chunk: Buffer) => {
    stdout += chunk.toString();
  };
  const onStderr = (chunk: Buffer) => {
    stderr += chunk.toString();
  };
  const onError = (error: Error) => {
    failure = error;
  };
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    failure ??= new Error(
      `Broker exited (${String(code ?? signal)}) before ${expected}: ${stderr}`,
    );
  };
  child.once("error", onError);
  child.once("close", onClose);
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  try {
    await waitFor(() => {
      if (failure) {
        throw failure;
      }
      return stdout.includes(expected);
    }, expected);
  } finally {
    child.off("error", onError);
    child.off("close", onClose);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
  }
}

async function startBroker(
  t: TestContext,
  brokerEntry = entry,
  flags: string[] = [],
): Promise<ChildProcess> {
  const broker = spawn(process.execPath, [...flags, brokerEntry], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  deferCleanup(t, async () => {
    if (broker.pid !== undefined && broker.exitCode === null && broker.signalCode === null) {
      const exited = once(broker, "exit");
      broker.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (broker.exitCode === null && broker.signalCode === null) {
          broker.kill("SIGKILL");
        }
      }, 5_000);
      killTimer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  });
  await waitForBrokerOutput(broker, "broker started");
  return broker;
}

for (const shutdown of ["SIGTERM", "listener error"]) {
  nodeTest(
    `broker shuts down cleanly after ${shutdown} with a late socket write error`,
    async (t) => {
      isolatedAgent(t);
      const broker = await startBroker(
        t,
        entry,
        preloadFlags(`
      import { Server } from 'node:net';
      const emit = Server.prototype.emit;
      Server.prototype.emit = function(event, socket, ...args) {
        if (event === 'connection') {
          socket.write = function() {
            this.destroy(Object.assign(new Error('late socket write'), { code: 'EPIPE' }));
            return false;
          };
          if (${JSON.stringify(shutdown)} === 'SIGTERM') {
            process.emit('SIGTERM');
          } else {
            this.emit('error', new Error('listener lost'));
          }
        }
        return emit.call(this, event, socket, ...args);
      };
    `),
      );
      const exit = once(broker, "exit");
      const socket = net.connect(prepareBrokerSocketPath());
      socket.on("error", () => undefined);
      deferCleanup(t, () => {
        socket.destroy();
      });
      assert.deepEqual(await exit, [0, null]);
      assert.equal(existsSync(pidPath()), false);
      assert.equal(existsSync(prepareBrokerSocketPath()), false);
    },
  );
}

nodeTest("broker sizes mail and broadcast frames once regardless of fan-out", async (t) => {
  isolatedAgent(t);
  const marker = path.join(text(process.env.HOME), "broker-encodings");
  await startBroker(
    t,
    entry,
    preloadFlags(`
    import { appendFileSync } from 'node:fs';
    const stringify = JSON.stringify;
    JSON.stringify = function(value, ...args) {
      if (value?.type === 'message' || value?.type === 'session_left') {
        appendFileSync(${JSON.stringify(marker)}, value.type + '\\n');
      }
      return stringify.call(this, value, ...args);
    };
  `),
  );
  const sender = new IntercomClient();
  const a = new IntercomClient();
  const b = new IntercomClient();
  const session = { cwd: ".", model: "fixture" };
  deferCleanup(t, async () => {
    await Promise.all([sender.disconnect(), a.disconnect(), b.disconnect()]);
  });
  await Promise.all([sender.connect(session), a.connect(session), b.connect(session)]);
  const aId = text(a.sessionId);
  const senderId = text(sender.sessionId);
  let serialized = 0;
  const attachments = Object.assign([], {
    toJSON() {
      serialized++;
      return [];
    },
  });
  const mail = once(a, "message");
  assert.equal(
    (await sender.send({ to: aId, exact: true }, { text: "hello 🦄", attachments })).delivered,
    true,
  );
  assert.equal(serialized, 1);
  assert.equal(record(record((await mail)[1]).content).text, "hello 🦄");
  const first = once(a, "session_left");
  const second = once(b, "session_left");
  await sender.disconnect();
  assert.deepEqual(await Promise.all([first, second]), [[senderId], [senderId]]);
  assert.equal(readFileSync(marker, "utf8"), "message\nsession_left\n");
  const last = once(b, "session_left");
  await a.disconnect();
  assert.deepEqual(await last, [aId]);
  await b.disconnect();
  assert.equal(readFileSync(marker, "utf8"), "message\nsession_left\nsession_left\n");
});

nodeTest("overlapping remote sends keep one sender and deliver independently", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const receiver = async (id: string) => {
    const client = new IntercomClient();
    deferCleanup(t, () => client.disconnect());
    const inbox: { from: SessionInfo; message: Message }[] = [];
    client.on("message", (from: SessionInfo, message: Message) => inbox.push({ from, message }));
    await client.connect({ cwd: "/receiver", model: "fixture" }, id);
    return { client, inbox };
  };
  const a = await receiver("peer-alpha");
  const b = await receiver("peer-bravo");

  const broker = prepareBrokerSocketPath();
  const runtime = mkdtempSync(path.join(path.dirname(broker), "proxy-"));
  deferCleanup(t, () => removeTempDir(runtime));
  // Each pipe forwards its own FIN. A sender can unregister while the broker
  // still has session_left frames in flight from another concurrent sender.
  const proxy = net.createServer({ allowHalfOpen: true });
  const proxySockets = new Set<net.Socket>();
  const trackSocket = (stream: net.Socket, partner: net.Socket): net.Socket => {
    proxySockets.add(stream);
    stream.on("error", () => {
      if (!partner.destroyed) {
        partner.destroy();
      }
    });
    stream.on("close", () => {
      proxySockets.delete(stream);
    });
    return stream;
  };
  const connectUpstream = (peer: net.Socket): net.Socket => {
    const target = net.connect(broker);
    trackSocket(peer, target);
    trackSocket(target, peer);
    return peer.pipe(target);
  };
  deferCleanup(t, async () => {
    for (const active of proxySockets) {
      active.destroy();
    }
    await proxy[Symbol.asyncDispose]();
  });
  proxy.listen(path.join(runtime, path.basename(broker)));
  await once(proxy, "listening");
  const send = (to: string, messageId: string, body: string) => {
    const task = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
      env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtime },
    });
    task.child.stdin?.end(
      JSON.stringify({
        version: 1,
        command: "send",
        origin: "desk",
        device: "laptop",
        from: { id: "pi-coord-11112222", name: "coordinator", cwd: "/source" },
        nativeSender: true,
        to,
        message: { messageId, text: body },
      }),
    );
    return task;
  };

  // Withhold only the first registration ACK. Its broker ID is already occupied;
  // the other commands must finish before this one can even look up its target.
  const first = send("peer-alpha", "held", "first for alpha");
  const connection: unknown[] = await Promise.race([
    once(proxy, "connection"),
    first.then(({ stdout }) => assert.fail(stdout)),
  ]);
  const [socket] = connection;
  assert.ok(socket instanceof net.Socket);
  const upstream = connectUpstream(socket);
  await once(upstream, "readable");
  proxy.on("connection", (peer) => {
    connectUpstream(peer).pipe(peer);
  });
  const later = await Promise.allSettled([
    send("peer-alpha", "same", "another for alpha"),
    send("peer-bravo", "other", "only for bravo"),
    send("peer-missing", "missing", "nobody should get this"),
  ]);
  upstream.pipe(socket);
  const delivered = (id: string) => ({ id, accepted: true, delivered: true });
  assert.deepEqual(json((await first).stdout).receipt, delivered("held"));
  const receipts = later.map((reply) => {
    if (reply.status === "rejected") {
      assert.fail(text(record(reply.reason).stdout));
    }
    return json(reply.value.stdout).receipt;
  });
  assert.deepEqual(receipts, [
    delivered("same"),
    delivered("other"),
    { id: "missing", accepted: false, delivered: false, reason: "Session not found" },
  ]);

  await Promise.all([a.client.listSessions(), b.client.listSessions()]);
  const received = (inbox: typeof a.inbox) =>
    inbox.map(({ from, message }) => {
      assert.partialDeepStrictEqual(from, {
        id: "remote-ecdca58625b4647f621505b7818f8db3",
        originPeer: "pi-coord-11112222@desk",
        nativeSender: true,
        name: "coordinator@desk",
        cwd: "/source",
      });
      return [message.id, message.content.text];
    });
  assert.deepEqual(received(a.inbox), [
    ["same", "another for alpha"],
    ["held", "first for alpha"],
  ]);
  assert.deepEqual(received(b.inbox), [["other", "only for bravo"]]);
});

for (const outcome of ["complete", "broker-error", "identity", "disconnect", "timeout"] as const) {
  nodeTest(`session list responses stay private through ${outcome}`, async (t) => {
    isolatedAgent(t);
    let socket: net.Socket | undefined;
    let requestId: unknown;
    const identity = {
      ...record(json('{"__proto__":{"pendingAsks":99},"snapshotExtension":{"retained":true}}')),
      id: "stream-peer",
      cwd: "/synthetic",
      model: "synthetic",
    };
    const server = net.createServer((peer) => {
      socket = peer;
      peer.on("error", () => {
        // The malformed-response cases intentionally close this peer.
      });
      peer.on(
        "data",
        createMessageReader(
          (value) => {
            const input = record(value);
            if (input.type === "register") {
              writeMessage(peer, {
                type: "registered",
                sessionId: "client-session",
              });
            } else if (input.type === "list") {
              requestId = input.requestId;
              writeMessage(peer, {
                type: "message",
                from: identity,
                message: {
                  id: "barrier",
                  timestamp: 1,
                  content: { text: "processed prior frames" },
                },
              });
            } else if (input.type === "unregister") {
              peer.end();
            }
          },
          (error) => {
            peer.destroy(error);
          },
        ),
      );
    });
    const serverPath = prepareBrokerSocketPath();
    await new Promise<void>((resolve) => {
      server.listen(serverPath, resolve);
    });
    const client = new IntercomClient(outcome === "timeout" ? { listTimeoutMs: 500 } : {});
    const errors: Error[] = [];
    client.on("error", (error: Error) => {
      errors.push(error);
    });
    deferCleanup(t, async () => {
      await client.disconnect();
      socket?.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    await client.connect({ cwd: "/client", model: "synthetic" });
    if (outcome === "complete") {
      await assert.rejects(client.last("old-peer"), /does not support last-message reads/);
      await assert.rejects(
        client.send("old-peer", {
          messageId: "guarded-on-old-broker",
          text: "must not be sent without negotiation",
          guard: {
            peerId: "old-peer",
            rootSessionId: "old-root",
            incarnation: "old-context",
            applicationGuard: "consent-1",
          },
        }),
        /does not support guarded delivery/,
      );
    }
    const barrier = once(client, "message");
    let settled = false;
    const result = client.listSessions();
    const settlement = result.then(
      () => {
        settled = true;
        return;
      },
      () => {
        settled = true;
        return;
      },
    );
    await barrier;
    assert.equal(settled, false, "actual following-message delivery proves list awaits its reply");
    assertDefined(socket);
    if (outcome === "timeout") {
      await assert.rejects(result, { code: "list_timeout" });
      await settlement;
      const expiredId = requestId;
      const nextBarrier = once(client, "message");
      let nextSettled = false;
      const next = client.listSessions().then((rows) => {
        nextSettled = true;
        return rows;
      });
      await nextBarrier;
      assert.notEqual(requestId, expiredId);
      const lateBarrier = once(client, "message");
      writeMessage(socket, {
        type: "sessions",
        requestId: expiredId,
        sessions: [{ ...identity, name: "expired snapshot" }],
      });
      writeMessage(socket, {
        type: "message",
        from: identity,
        message: { id: "after-expiry", timestamp: 2, content: { text: "late frame processed" } },
      });
      await lateBarrier;
      assert.equal(nextSettled, false, "an expired response cannot complete a later request");
      writeMessage(socket, {
        type: "sessions",
        requestId,
        sessions: [{ ...identity, status: "busy" }],
      });
      assert.deepEqual(await next, [{ ...identity, status: "busy" }]);
      assert.deepEqual(errors, []);
      return;
    }
    if (outcome === "disconnect") {
      socket.destroy();
    } else if (outcome === "broker-error") {
      writeMessage(socket, {
        type: "sessions",
        requestId,
        sessions: [],
        error: "snapshot rejected",
      });
    } else {
      const rows: unknown[] = [{ ...identity, status: "busy" }];
      if (outcome === "identity") {
        rows.push({ id: identity.id, cwd: "" });
      }
      writeMessage(socket, { type: "sessions", requestId, sessions: rows });
    }
    if (outcome === "complete") {
      const sessions = await result;
      const [session] = sessions;
      assert.ok(session !== undefined, "expected one session row");
      assert.equal(Object.getPrototypeOf(session), Object.prototype);
      assert.equal(Object.hasOwn(session, "__proto__"), true);
      assert.deepEqual(Object.getOwnPropertyDescriptor(session, "__proto__")?.value, {
        pendingAsks: 99,
      });
      assert.equal("pendingAsks" in session, false);
      assert.deepEqual(sessions, [{ ...identity, status: "busy" }]);
      assert.deepEqual(errors, []);
    } else {
      await assert.rejects(
        result,
        outcome === "broker-error" ? /snapshot rejected/ : /disconnected|protocol error/i,
      );
      assert.equal(errors.length, outcome === "broker-error" || outcome === "disconnect" ? 0 : 1);
    }
    await settlement;
    assert.equal(settled, true);
  });
}

nodeTest(
  "disconnect joins an acquiring socket and repeated close leaves no registered peer",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        // Closing acquisition may reset the peer before registration.
      });
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            const message = record(value);
            if (message.type === "register") {
              writeMessage(socket, { type: "registered", sessionId: "closing-client" });
            } else if (message.type === "unregister") {
              socket.end();
            }
          },
          () => socket.destroy(),
        ),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    const client = new IntercomClient();
    client.on("error", () => {
      // This case deliberately closes acquisition before registration.
    });
    deferCleanup(t, async () => {
      await client.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    const acquired = once(server, "connection");
    const connecting = client.connect({ cwd: "/closing", model: "fixture" }).then(
      () => "connected",
      () => "cancelled",
    );
    const closing = client.disconnect();
    await acquired;
    await Promise.all([closing, client.disconnect()]);
    await connecting;
    assert.equal(
      client.isConnected(),
      false,
      "late acquisition cannot register after close resolves",
    );
    assert.equal(client.sessionId, null);
    await client.disconnect();
  },
);

nodeTest(
  "registration whose deadline expires during socket acquisition sends no frames",
  async (t) => {
    isolatedAgent(t);
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    deferCleanup(
      t,
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const connect = net.connect;
    t.mock.method(net, "connect", (endpoint: string) => {
      const socket = connect(endpoint);
      socket.once("connect", () => {
        now += 60_000;
      });
      return socket;
    });
    const client = new IntercomClient();
    const accepted = once(server, "connection");
    const connecting = assert.rejects(
      client.connect({ cwd: ".", model: "fixture" }),
      /Connection timeout/,
    );
    const peer: unknown = (await accepted)[0];
    assert.ok(peer instanceof net.Socket);
    deferCleanup(t, () => {
      peer.destroy();
    });
    let written = 0;
    peer.on("data", (chunk: Buffer) => {
      written += chunk.length;
    });
    await Promise.all([connecting, once(peer, "close")]);
    assert.equal(written, 0);
    assert.equal(client.isConnected(), false);
  },
);

nodeTest(
  "client connect retries a coalesced registered and reconnect registration",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    const sockets = new Set<net.Socket>();
    const presence: number[] = [];
    const leadPaths: unknown[] = [];
    let connections = 0;
    let activePeer: net.Socket | undefined;
    const server = net.createServer((socket) => {
      activePeer = socket;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      connections += 1;
      const current = connections;
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            const message = record(value);
            if (message.type === "register") {
              if (current === 1) {
                socket.write(
                  encodedFrame(
                    { type: "registered", sessionId: "first-session" },
                    { type: "reconnect" },
                  ),
                );
              } else {
                writeMessage(socket, {
                  type: "registered",
                  sessionId: "second-session",
                  projectLeads: 1,
                  parking: true,
                });
              }
            } else if (message.type === "presence") {
              presence.push(current);
              if (message.leadPaths !== undefined) {
                leadPaths.push(message.leadPaths);
              }
            } else if (message.type === "list") {
              writeMessage(socket, {
                type: "sessions",
                requestId: message.requestId,
                sessions: [],
              });
            } else if (message.type === "unregister") {
              socket.end();
            }
          },
          (error) => socket.destroy(error),
        ),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    const client = new IntercomClient({ sendTimeoutMs: 75 });
    client.on("error", () => undefined);
    client.on("reconnect", () => client.updatePresence({ status: "must not reach old broker" }));
    deferCleanup(t, async () => {
      await client.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    await client.connect({ cwd: "/coalesced", model: "fixture" });
    assert.equal(connections, 2);
    assert.equal(client.sessionId, "second-session");
    assert.equal(client.isConnected(), true);
    // The redirected transport has closed before the next registration.
    assert.deepEqual(presence, []);
    let serialized = 0;
    const hashes = ["a".repeat(64)];
    const refs = Object.assign([...hashes], {
      toJSON() {
        serialized++;
        return hashes;
      },
    });
    client.updatePresence({ leadSignals: { refs, dependencies: [] } });
    assert.deepEqual(await client.projectLeads(false), []);
    assert.deepEqual(presence, [2]);
    assert.equal(serialized, 1);
    assert.equal(await client.projectLeads(false), undefined);
    assert.equal(
      await client.park(),
      false,
      "a missing acknowledgement cannot hold the park queue",
    );
    assert.doesNotThrow(() => {
      client.updatePresence({ leadPaths: ["x".repeat(MAX_FRAME_SIZE_BYTES), "README.md"] });
    });
    assert.throws(
      () => client.updatePresence({ name: "x".repeat(MAX_FRAME_SIZE_BYTES) }),
      /Intercom message too large/u,
    );
    assert.deepEqual(await client.projectLeads(true), []);
    assert.deepEqual(presence, [2, 2], "only the bounded lead update reached the broker");
    assert.deepEqual(leadPaths, [["README.md"]]);
    const signal = AbortSignal.timeout(1000);
    const changed = client.waitForProjectChange(signal);
    assertDefined(activePeer);
    writeMessage(activePeer, { type: "reconnect" });
    await changed;
    assert.equal(signal.aborted, false, "reconnect wakes the roster before its deadline");
    await client.disconnect();
    await client.connect({ cwd: "/coalesced", model: "fixture" });
    assert.deepEqual(await client.projectLeads(false), []);
  },
);

nodeTest(
  "non-reconnect shutdown flushes queued socket writes before exiting",
  { timeout: 30000 },
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const sender = new IntercomClient({ sendTimeoutMs: 12000 });
    sender.on("error", () => undefined);
    deferCleanup(t, () => sender.disconnect());
    await sender.connect({ name: "flush-sender", cwd: "/send", model: "fixture" });
    const frames: Array<Record<string, unknown>> = [];
    const raw = net.connect(prepareBrokerSocketPath());
    raw.on("error", () => undefined);
    deferCleanup(t, () => {
      raw.destroy();
    });
    raw.on(
      "data",
      createMessageReader(
        (msg) => frames.push(record(msg)),
        () => undefined,
      ),
    );
    await once(raw, "connect");
    writeMessage(raw, {
      type: "register",
      requestedId: "flush-receiver",
      session: { name: "flush-receiver", cwd: "/recv", model: "fixture" },
    });
    await waitFor(
      () => frames.some((frame) => frame.type === "registered"),
      "receiver registration",
    );
    raw.pause();
    const size = MAX_FRAME_SIZE_BYTES - 8192;
    const texts = Array.from({ length: 3 }, (_, index) => String(index).repeat(size));
    for (const body of texts) {
      const receipt = await sender.send("flush-receiver", { text: body });
      assert.equal(receipt.delivered, true);
    }
    const exited = once(broker, "exit");
    broker.kill("SIGTERM");
    const settled = await Promise.race([
      exited.then(() => "exited"),
      delay(150).then(() => "waiting"),
    ]);
    assert.equal(settled, "waiting", "queued socket writes keep shutdown alive");
    raw.resume();
    await waitFor(
      () => frames.filter((frame) => frame.type === "message").length === texts.length,
      "queued message delivery",
    );
    assert.deepEqual(
      frames
        .filter((frame) => frame.type === "message")
        .map((frame) => record(record(frame.message).content).text),
      texts,
    );
    assert.deepEqual(await exited, [0, null]);
  },
);

nodeTest(
  "last-message relay uses live listTimeoutMs and shared timeout wording",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([requester.disconnect(), owner.disconnect()]);
    });
    requester.on("error", () => undefined);
    owner.on("error", () => undefined);
    await requester.connect({ name: "timeout-reader", cwd: "/reader", model: "fixture" });
    await owner.connect({ name: "timeout-owner", cwd: "/owner", model: "fixture" });
    assertDefined(owner.sessionId);
    owner.on("last_request", () => undefined);
    const configDir = path.join(text(process.env.PI_CODING_AGENT_DIR), "intercom");
    mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ listTimeoutMs: 500 }));
    const started = Date.now();
    assert.deepEqual(await requester.last(owner.sessionId), {
      error: "Last-message read timed out",
    });
    assert.ok(Date.now() - started < 3000, "broker relay honored the live list timeout");
    writeFileSync(configPath, JSON.stringify({ listTimeoutMs: 5000 }));
    const brief = new IntercomClient({ listTimeoutMs: 100 });
    brief.on("error", () => undefined);
    deferCleanup(t, () => brief.disconnect());
    await brief.connect({ name: "brief-reader", cwd: "/brief", model: "fixture" });
    await assert.rejects(brief.last(owner.sessionId), {
      message: "Last-message read timed out",
    });
  },
);

nodeTest(
  "last-message relay accepts UTF-16 surrogate-snapped page offsets",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([requester.disconnect(), owner.disconnect()]);
    });
    requester.on("error", () => undefined);
    owner.on("error", () => undefined);
    await requester.connect({ name: "snap-reader", cwd: "/reader", model: "fixture" });
    const identity = { name: "snap-owner", cwd: "/owner", model: "fixture" };
    await owner.connect(identity);
    assertDefined(owner.sessionId);
    const session = { ...identity, id: owner.sessionId };
    const responses = new Map<string, unknown>([
      ["0:2", { session, entryId: "emoji", offset: 0, text: "A", totalLength: 4, nextOffset: 1 }],
      ["1:1", { session, entryId: "emoji", offset: 1, text: "😀", totalLength: 4, nextOffset: 3 }],
      ["2:2", { session, entryId: "emoji", offset: 1, text: "😀", totalLength: 4, nextOffset: 3 }],
    ]);
    owner.on("last_request", (request: { requestId: string; query: LastMessageQuery }) => {
      const key = `${String(request.query.offset ?? 0)}:${String(request.query.limit ?? 16384)}`;
      owner.respondLast(request.requestId, responses.get(key) ?? { error: "unexpected query" });
    });
    for (const [offset, limit, expected] of [
      [0, 2, responses.get("0:2")],
      [1, 1, responses.get("1:1")],
      [2, 2, responses.get("2:2")],
    ] as const) {
      assert.deepEqual(await requester.last(owner.sessionId, { offset, limit }), expected);
    }
  },
);

nodeTest(
  "last-message frames correlate concurrent pages without using direct-message delivery",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    const other = new IntercomClient();
    for (const client of [requester, owner, other]) {
      client.on("error", (error: Error) => assert.fail(error.message));
      client.on("message", () => assert.fail("A last read must not use the model delivery path"));
    }
    try {
      await requester.connect({ name: "reader", cwd: "/reader", model: "fixture" });
      const identity = { name: "owner", cwd: "/owner", model: "fixture", status: "thinking" };
      await owner.connect(identity);
      await other.connect({ name: "other", cwd: "/other", model: "fixture" });
      assertDefined(owner.sessionId);
      const session = { ...identity, id: owner.sessionId };
      const requests: Array<{ requestId: string; from: SessionInfo; query: LastMessageQuery }> = [];
      const forwarded = new EventEmitter();
      const bothForwarded = once(forwarded, "ready");
      owner.on("last_request", (request: (typeof requests)[number]) => {
        requests.push(request);
        if (requests.length === 2) {
          forwarded.emit("ready");
        }
      });
      const pending = [
        requester.last(owner.sessionId, { limit: 4 }),
        requester.last(owner.sessionId, { entryId: "entry-a", offset: 4, limit: 4 }),
      ];
      await bothForwarded;
      const [firstForward, secondForward] = requests;
      assert.ok(
        firstForward !== undefined && secondForward !== undefined,
        "expected two forwarded reads",
      );
      // An observed response on the forger's socket proves the broker processed its earlier forgery.
      other.respondLast(secondForward.requestId, { error: "forged response" });
      await other.listSessions();
      owner.respondLast(secondForward.requestId, {
        session,
        entryId: "entry-a",
        text: "tail",
        offset: 4,
        totalLength: 8,
      });
      owner.respondLast(firstForward.requestId, {
        session,
        entryId: "entry-a",
        text: "head",
        offset: 0,
        totalLength: 8,
        nextOffset: 4,
      });
      const [head, tail] = await Promise.all(pending);
      assert.deepEqual(head, {
        session,
        entryId: "entry-a",
        text: "head",
        offset: 0,
        totalLength: 8,
        nextOffset: 4,
      });
      assert.deepEqual(tail, {
        session,
        entryId: "entry-a",
        text: "tail",
        offset: 4,
        totalLength: 8,
      });
      assert.equal(requests.length, 2);
      assert.equal(firstForward.from.id, requester.sessionId);
      assert.notEqual(firstForward.requestId, secondForward.requestId);
      assert.deepEqual(await requester.last("missing"), { error: "Session not found" });
      assert.deepEqual(await requester.last(other.sessionId ?? ""), {
        error: "Recipient has no last-message reader.",
      });
      await assert.rejects(
        requester.last(owner.sessionId, { limit: 16385 }),
        /Invalid last-message query/,
      );

      owner.removeAllListeners("last_request");
      const escapedPage = "\0".repeat(16384);
      owner.on("last_request", (request: (typeof requests)[number]) => {
        owner.respondLast(request.requestId, {
          session,
          entryId: "escaped",
          text: escapedPage,
          offset: 0,
          totalLength: 16384,
        });
      });
      assert.deepEqual(await requester.last(owner.sessionId), {
        session,
        entryId: "escaped",
        text: escapedPage,
        offset: 0,
        totalLength: 16384,
      });

      owner.removeAllListeners("last_request");
      owner.on("last_request", (request: (typeof requests)[number]) => {
        owner.respondLast(request.requestId, {
          session,
          entryId: "wrong-entry",
          text: "tail",
          offset: 4,
          totalLength: 8,
        });
      });
      assert.deepEqual(await requester.last(owner.sessionId, { entryId: "entry-a", offset: 4 }), {
        error: "Recipient returned an invalid last-message page",
      });
      owner.removeAllListeners("last_request");
      const dispatched = once(owner, "last_request");
      const disconnected = requester.last(owner.sessionId);
      await dispatched;
      await owner.disconnect();
      assert.deepEqual(await disconnected, { error: "Peer disconnected during last-message read" });
    } finally {
      await Promise.all([requester.disconnect(), owner.disconnect(), other.disconnect()]);
    }
  },
);

nodeTest(
  "guarded broker sends bind one exact main context while ordinary names remain usable",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (incarnation?: string, rootSessionId = "original-root") => {
      const client = new IntercomClient();
      clients.push(client);
      client.on("error", (error: Error) => assert.fail(error.message));
      await client.connect(
        {
          name: rootSessionId === "original-root" ? "ordinary-name" : rootSessionId,
          cwd: "/fixture",
          model: "fixture",
          rootSessionId,
          ...(incarnation !== undefined
            ? ({ incarnation, guardedDelivery: 1, applicationGuard: "consent-1" } as const)
            : {}),
        },
        nativePeerId(rootSessionId),
      );
      return client;
    };
    try {
      const sender = await connect(undefined, "sender-root");
      const owner = await connect("context-1");
      const peerId = text(owner.sessionId);
      const guard = {
        rootSessionId: "original-root",
        peerId,
        incarnation: "context-1",
        applicationGuard: "consent-1",
      };
      const options = {
        text: "original command",
        expectsReply: false,
        delivery: "passive",
        guard,
      } as const;
      const messages: Message[] = [];
      owner.on("message", (_from: SessionInfo, message: Message) => {
        messages.push(message);
      });
      const accepted = await sender.send(peerId, { ...options, messageId: "original-command" });
      assert.equal(accepted.delivered, true);
      await owner.listSessions();
      assert.equal(messages.length, 1);
      const [command] = messages;
      assert.ok(command !== undefined, "expected one command message");
      assert.equal(command.id, "original-command");
      for (const changed of [
        { ...guard, rootSessionId: "wrong-root" },
        { ...guard, incarnation: "stale-context" },
        { ...guard, applicationGuard: "stale-consent" },
        { ...guard, peerId: "wrong-peer" },
      ]) {
        // Each response is the real broker's negative admission, not a client predicate.
        const denied = await sender.send(peerId, {
          ...options,
          guard: changed,
          messageId: JSON.stringify(changed),
        });
        assert.equal(denied.accepted, false);
      }
      assert.equal(
        (await sender.send("ordinary-name", { ...options, messageId: "guarded-name" })).accepted,
        false,
      );
      const duplicate = await connect("duplicate-context");
      assert.notEqual(duplicate.sessionId, peerId);
      assert.equal(
        (await sender.send(peerId, { ...options, messageId: "ambiguous-root" })).reason,
        "Guarded root is ambiguous",
      );
      await duplicate.disconnect();
      await owner.disconnect();
      const replacement = await connect("context-2");
      assert.equal(replacement.sessionId, peerId, "a later context can reuse a requested peer ID");
      const replacementMessages: unknown[] = [];
      replacement.on("message", (...message: unknown[]) => {
        replacementMessages.push(message);
      });
      assert.equal(
        (await sender.send(peerId, { ...options, messageId: "old-handle" })).reason,
        "Guarded target changed",
      );
      assert.equal(
        (await sender.send("ordinary-name", { text: "ordinary local send", messageId: "ordinary" }))
          .delivered,
        true,
        "ordinary convenience names still work",
      );
      await sender.disconnect();
      const ordinary = once(replacement, "message");
      const legacy = await connect(undefined, "legacy-root");
      assert.equal((await legacy.send(peerId, { text: "ordinary local send" })).delivered, true);
      await ordinary;
      await replacement.listSessions();
      assert.equal(
        replacementMessages.length,
        2,
        "no stale guarded command reached the replacement",
      );
      assert.equal(
        (
          await legacy.send(peerId, {
            ...options,
            guard: { ...guard, incarnation: "context-2" },
            messageId: "fresh-handle",
          })
        ).accepted,
        true,
      );
      assert.equal(
        (
          await replacement.send(text(legacy.sessionId), {
            ...options,
            guard: {
              rootSessionId: "legacy-root",
              peerId: text(legacy.sessionId),
              incarnation: "missing",
              applicationGuard: "consent-1",
            },
            messageId: "legacy-recipient",
          })
        ).reason,
        "Recipient does not support guarded delivery",
      );
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "collaboration lineage restricts discovery and all delivery paths at the broker",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (
      native: string,
      rootSessionId?: string,
      parentSessionId?: string,
      name = native,
    ) => {
      const client = new IntercomClient();
      client.on("error", () => {
        /* Invalid registrations below close their own sockets. */
      });
      clients.push(client);
      await client.connect(
        { name, cwd: `/projects/${native}`, model: "fixture", rootSessionId, parentSessionId },
        nativePeerId(native),
      );
      return client;
    };
    try {
      const main = await connect("main-a", "main-a");
      const child = await connect("child-a", "main-a", "main-a");
      const sibling = await connect("sibling-a", "main-a", "main-a", "worker");
      const otherMain = await connect("main-b", "main-b");
      const otherChild = await connect("child-b", "main-b", "main-b", "worker");
      const legacy = await connect("legacy");
      const ids = async (client: IntercomClient) =>
        new Set((await client.listSessions()).map((session) => session.id));
      assert.deepEqual(
        await ids(main),
        new Set([
          main.sessionId,
          child.sessionId,
          sibling.sessionId,
          otherMain.sessionId,
          legacy.sessionId,
        ]),
      );
      assert.deepEqual(
        await ids(child),
        new Set([main.sessionId, child.sessionId, sibling.sessionId]),
      );
      assert.deepEqual(
        await ids(legacy),
        new Set([main.sessionId, otherMain.sessionId, legacy.sessionId]),
      );
      const candidates = async (target: string) =>
        (await child.listSessions(target)).map((peer) => peer.id);
      assert.deepEqual(await candidates("WORKER"), [sibling.sessionId]);
      const upperId = text(sibling.sessionId).toUpperCase();
      child.updatePresence({ name: upperId });
      assert.deepEqual(await candidates(upperId), [sibling.sessionId]);
      assert.equal((await child.send(upperId, { text: "ID beats a name" })).delivered, true);
      assert.equal(
        (await child.send({ to: upperId, exact: true }, { text: "exact case" })).reason,
        "Session not found",
      );
      assert.deepEqual(await candidates(text(otherMain.sessionId)), []);
      assert.deepEqual(await candidates(text(sibling.sessionId).slice(0, 16)), [sibling.sessionId]);
      child.updatePresence({ name: "worker" });
      // Recovery hints for either kind of ambiguity need all visible names and IDs.
      assert.deepEqual(await candidates("worker"), [
        main.sessionId,
        child.sessionId,
        sibling.sessionId,
      ]);
      assert.deepEqual(await candidates("pi-"), [
        main.sessionId,
        child.sessionId,
        sibling.sessionId,
      ]);
      child.updatePresence({ name: "child-a" });
      assert.deepEqual(await candidates("worker"), [sibling.sessionId]);
      const delivered = once(sibling, "message");
      const receipt = await child.send("worker", { text: "visible sibling only" });
      assert.equal(receipt.delivered, true, "hidden duplicate names must not create ambiguity");
      const payload = await delivered;
      assert.equal(record(payload[0]).id, child.sessionId);
      const forbidden = await child.send(otherMain.sessionId ?? "", { text: "forbidden" });
      assert.equal(forbidden.accepted, false);
      assert.equal(forbidden.reason, "Session not found");
      assert.equal(
        (await main.send(otherChild.sessionId ?? "", { text: "foreign child" })).reason,
        "Session not found",
      );

      let lastRequests = 0;
      otherChild.on("last_request", () => {
        lastRequests += 1;
      });
      assert.deepEqual(await main.last(otherChild.sessionId ?? ""), { error: "Session not found" });
      await otherChild.listSessions(); // Real recipient socket barrier after the denied broker request.
      assert.equal(lastRequests, 0);

      // A peer cannot switch its collaboration group through a presence frame.
      assertDefined(child.sessionId);
      const raw = net.connect(prepareBrokerSocketPath());
      raw.on("error", (error: Error) => assert.fail(error.message));
      try {
        await once(raw, "connect");
        const events = new EventEmitter();
        raw.on(
          "data",
          createMessageReader(
            (value) => {
              events.emit("frame", value);
            },
            (error) => {
              raw.destroy(error);
            },
          ),
        );
        const registered = once(events, "frame");
        writeMessage(raw, {
          type: "register",
          session: {
            cwd: "/raw",
            model: "fixture",
            rootSessionId: "main-a",
            parentSessionId: "main-a",
          },
        });
        const registration = record((await registered)[0]);
        const malformed = { type: "send", to: "x", message: { id: "" } };
        malformed.message.id = "x".repeat(
          MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(malformed)),
        );
        const refused = once(events, "frame");
        writeMessage(raw, malformed);
        assert.deepEqual(record((await refused)[0]), {
          type: "delivery_failed",
          messageId: "unknown",
          reason: "Invalid message format",
        });
        assert.deepEqual(await main.last(text(registration.sessionId)), {
          error: "Recipient does not support last-message reads; reload its extension.",
        });
        writeMessage(raw, { type: "presence", rootSessionId: "main-b", parentSessionId: "main-b" });
        const listed = once(events, "frame");
        writeMessage(raw, { type: "list", requestId: "pinned-lineage" });
        const snapshot = record((await listed)[0]);
        const visible = array(snapshot.sessions).map((session) => record(session));
        assert.equal(
          visible.some((session) => session.id === otherMain.sessionId),
          false,
        );
        assert.equal(
          visible.some((session) => session.id === main.sessionId),
          true,
        );
        const rawLeft = once(child, "session_left");
        raw.destroy();
        await rawLeft;
      } finally {
        raw.destroy();
      }
      await assert.rejects(
        connect("nested", "child-a", "child-a"),
        /disconnected|protocol|closed/i,
      );
      await connect("orphaned-first", "future-parent", "future-parent");
      await assert.rejects(
        connect("future-parent", "main-a", "main-a"),
        /disconnected|protocol|closed/i,
      );
      await connect("wrong-main", "different-root");
      await assert.rejects(
        connect("wrong-main-child", "wrong-main", "wrong-main"),
        /disconnected|protocol|closed/i,
      );
      await assert.rejects(
        connect("invalid", "main-a", "other-parent"),
        /disconnected|protocol|closed/i,
      );
      const left: string[] = [];
      child.on("session_left", (id: string) => {
        left.push(id);
      });
      await otherChild.disconnect();
      await child.listSessions();
      assert.deepEqual(left, [], "hidden disconnects must not expose foreign child IDs");
      const parentLeft = once(child, "session_left");
      await main.disconnect();
      await parentLeft;
      assert.deepEqual(await ids(child), new Set([child.sessionId, sibling.sessionId]));
      await sibling.listSessions();
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "a parked child keeps its identity and admitted input until one genuine wake",
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (native: string, root = "main-p", client = new IntercomClient()) => {
      client.on("error", (error: Error) => assert.fail(error.message));
      clients.push(client);
      const parent = native === root ? undefined : root;
      await client.connect(
        {
          name: native,
          cwd: `/p/${native}`,
          model: "fixture",
          rootSessionId: root,
          parentSessionId: parent,
        },
        nativePeerId(native),
      );
      return client;
    };
    try {
      const main = await connect("main-p");
      const child = await connect("child-p");
      const sender = await connect("sibling-p");
      const childId = text(child.sessionId);
      for (const client of [main, sender]) {
        client.on("session_left", (id: string) =>
          assert.notEqual(id, childId, "parking is no departure"),
        );
      }
      const wakes: string[] = [];
      main.on("wake", (id: string) => {
        wakes.push(id);
      });
      child.updatePresence({ status: "idle" });
      await child.listSessions();
      const routed: string[] = [];
      child.on("message", (_from: SessionInfo, message: Message) => {
        routed.push(message.content.text);
      });
      assert.equal(await child.park(), true);
      // This register fits the wire but its resolved session row will not fit a list frame.
      // Reject it before evicting the still-live fenced connection.
      const raw = net.connect(prepareBrokerSocketPath());
      raw.on("error", () => undefined);
      deferCleanup(t, () => {
        raw.destroy();
      });
      await once(raw, "connect");
      raw.resume();
      const rejected = once(raw, "close");
      const replacement = {
        type: "register",
        requestedId: childId,
        session: { cwd: "", model: "fixture", rootSessionId: "main-p", parentSessionId: "main-p" },
      };
      replacement.session.cwd = "x".repeat(
        MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(replacement)),
      );
      writeMessage(raw, replacement);
      await rejected;
      assert.ok((await child.listSessions()).some((row) => row.id === childId));
      const latest = await sender.send(childId, {
        text: "latest while parked",
      });
      assert.deepEqual([latest.accepted, latest.delivered, latest.queued], [true, false, true]);
      const flushedLive = once(child, "message");
      await child.park(false);
      await flushedLive;
      assert.equal(await child.park(), true);
      assert.deepEqual(routed, ["latest while parked"]);
      // Parked input passes the same final-envelope admission as resident delivery: this send
      // frame fits exactly, but the delivered envelope adds sender metadata.
      const probe = await sender.send(childId, { text: "x".repeat(MAX_FRAME_SIZE_BYTES) }).then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : ""),
      );
      const frame = Number(/\((\d+) bytes/.exec(probe)?.[1]);
      const fits = "x".repeat(2 * MAX_FRAME_SIZE_BYTES - frame);
      const oversized = await sender.send(childId, { text: fits });
      assert.equal(oversized.accepted, false, JSON.stringify({ ...oversized, frame }));
      await child.disconnect();
      const woke = once(main, "wake");
      assert.equal((await sender.send(childId, { text: "work" })).queued, true);
      await woke;
      await main.listSessions(); // Socket barrier: any second wake would precede this reply.
      assert.deepEqual(wakes, [childId], "exit alone never wakes the child before new input");
      main.on("last_request", (request: { requestId: string; parked?: SessionInfo }) => {
        assert.equal(request.parked?.id, childId);
        main.respondLast(request.requestId, {
          session: request.parked,
          entryId: "captured",
          text: "from captured history",
          offset: 0,
          totalLength: 21,
        });
      });
      assert.equal(record(await sender.last(childId)).text, "from captured history");
      // Only the exited child's own runtime owns its receipts: the broker refuses, never relays.
      assert.deepEqual(
        await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }),
        {
          error: "publication_unavailable",
        },
      );
      await main.listSessions();
      assert.deepEqual(wakes, [childId], "a receipt read never wakes the parked child");
      // Without its main, the exited child's reads are refused at once, never sent to its closed
      // transport to time out.
      const mainId = text(main.sessionId);
      const left = once(sender, "session_left");
      await main.disconnect();
      assert.deepEqual(await left, [mainId]);
      assert.deepEqual(
        await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }),
        {
          error: "publication_unavailable",
        },
      );
      assert.deepEqual(await sender.last(childId), {
        error: "Parked session history is unavailable.",
      });
      // No live session remains, yet the broker still owes the admitted input.
      await sender.disconnect();
      await delay(6000); // Past the broker's five-second idle shutdown check.
      assert.equal(broker.exitCode, null, "owed parked input keeps the broker alive");
      const returned = new IntercomClient();
      const owed = once(returned, "wake");
      await connect("main-p", "main-p", returned);
      assert.deepEqual(await owed, [childId], "a returning main is woken for the owed input");
      const restored = new IntercomClient();
      clients.push(restored);
      const received: string[] = [];
      const flushed = new Promise<void>((resolve) => {
        restored.on("message", (_from: SessionInfo, message: Message) => {
          received.push(message.content.text);
          if (received.length === 1) {
            resolve();
          }
        });
      });
      await restored.connect(
        {
          name: "child-p",
          cwd: "/p/child-p",
          model: "fixture",
          rootSessionId: "main-p",
          parentSessionId: "main-p",
        },
        nativePeerId("child-p"),
      );
      assert.equal(restored.sessionId, childId);
      await flushed;
      assert.deepEqual(received, ["work"]);
      const row = (await returned.listSessions()).find((info) => info.id === childId);
      assert.equal(row?.id, childId);
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "parked wake failures reach waiting senders without losing input or trusting other peers",
  { timeout: 30000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    deferCleanup(t, async () => {
      await Promise.all(clients.map((client) => client.disconnect()));
    });
    const main = new IntercomClient();
    const child = new IntercomClient();
    const sender = new IntercomClient();
    const other = new IntercomClient();
    const legacy = new IntercomClient();
    const attacker = new IntercomClient();
    clients.push(main, child, sender, other, legacy, attacker);
    for (const client of clients) {
      client.on("error", (error: Error) => assert.fail(error.message));
    }
    const wakes: Array<[string, string]> = [];
    const failures: Array<[string, string, string]> = [];
    main.on("wake_request", (peer: string, request: string) => {
      wakes.push([peer, request]);
    });
    sender.on("wake_failed", (peer: string, id: string, reason: string) => {
      failures.push([peer, id, reason]);
    });
    other.on("wake_failed", () => {
      // Opt in to the broker's failure notices.
    });
    attacker.on("wake_request", () => {
      // Negotiate wake responses so the broker can reject a forged outcome.
    });
    const connect = (client: IntercomClient, name: string, parent = "wake-owner") =>
      client.connect(
        {
          name,
          cwd: `/p/${name}`,
          model: "fixture",
          rootSessionId: "wake-owner",
          ...(name === "wake-owner" ? {} : { parentSessionId: parent }),
        },
        nativePeerId(name),
      );
    await connect(main, "wake-owner");
    await connect(child, "wake-child");
    await connect(sender, "wake-sender");
    await connect(other, "wake-other");
    await connect(legacy, "wake-legacy");
    await connect(attacker, "wake-attacker");
    const childId = text(child.sessionId);
    assert.equal(await child.park(), true);
    await child.disconnect();

    const firstWake = once(main, "wake_request");
    const first = await sender.send(childId, { text: "first ask" });
    assert.deepEqual([first.accepted, first.delivered, first.queued], [true, false, true]);
    assert.match(text(first.reason), /parked child/);
    const firstRequest = array(await firstWake);
    assert.equal(firstRequest[0], childId);
    const request = text(firstRequest[1]);
    const second = await other.send(childId, { text: "second ask" });
    assert.equal(second.queued, true);
    await main.listSessions();
    assert.equal(wakes.length, 1, "the second input waits behind the in-flight wake");

    attacker.respondWake(text(request), { status: "failed", reason: "forged failure" });
    await attacker.listSessions();
    await sender.listSessions();
    assert.deepEqual(failures, [], "another peer cannot report the owner's wake outcome");

    const firstFailure = once(sender, "wake_failed");
    const retry = once(main, "wake_request");
    main.respondWake(text(request), { status: "failed", reason: "saved directory unavailable" });
    assert.deepEqual(await firstFailure, [childId, first.id, "saved directory unavailable"]);
    const retryRequest = array(await retry);
    assert.equal(retryRequest[0], childId);
    const retryId = text(retryRequest[1]);
    const otherFailure = once(other, "wake_failed");
    main.respondWake(text(retryId), { status: "failed", reason: "saved directory unavailable" });
    assert.deepEqual(await otherFailure, [childId, second.id, "saved directory unavailable"]);
    await main.listSessions();
    assert.equal(wakes.length, 2, "a failed wake does not spin without new input");

    // Adding a listener after registration does not negotiate notices with the broker.
    const unnegotiated: unknown[] = [];
    legacy.on("wake_failed", (...notice: unknown[]) => {
      unnegotiated.push(notice);
    });
    const thirdWake = once(main, "wake_request");
    const third = await legacy.send(childId, { text: "third ask" });
    assert.deepEqual([third.accepted, third.delivered, third.queued], [true, false, true]);
    assert.match(text(third.reason), /last wake failed: saved directory unavailable/);
    assert.match(text(third.reason), /may still arrive/);
    const thirdId = text(array(await thirdWake)[1]);
    main.respondWake(thirdId, { status: "requested" });
    await main.listSessions();
    await legacy.listSessions();
    assert.deepEqual(unnegotiated, [], "a non-negotiating sender receives no unknown notice");

    const fourthWake = once(main, "wake_request");
    const fourth = await sender.send(childId, { text: "fourth message" });
    assert.equal(fourth.queued, true);
    assert.doesNotMatch(text(fourth.reason), /last wake failed/);
    const fourthId = text(array(await fourthWake)[1]);

    const restored = new IntercomClient();
    clients.push(restored);
    restored.on("error", (error: Error) => assert.fail(error.message));
    const received: string[] = [];
    const flushed = new Promise<void>((resolve) => {
      restored.on("message", (_from: SessionInfo, message: Message) => {
        received.push(message.content.text);
        if (received.length === 4) {
          resolve();
        }
      });
    });
    const registration = once(main, "wake_registered");
    await connect(restored, "wake-child");
    assert.deepEqual(await registration, [fourthId]);
    await flushed;
    assert.deepEqual(received, ["first ask", "second ask", "third ask", "fourth message"]);
    const prior = failures.length;
    main.respondWake(fourthId, { status: "failed", reason: "stale failure" });
    await main.listSessions();
    await sender.listSessions();
    assert.equal(failures.length, prior, "a late result cannot report failure after registration");
  },
);

nodeTest(
  "parked queues reject excess count and bytes without dropping admitted mail",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const sender = new IntercomClient();
    const child = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([sender.disconnect(), child.disconnect()]);
    });
    const wakes: Array<[string, string]> = [];
    sender.on("wake_request", (recipient: string, requestId: string) => {
      wakes.push([recipient, requestId]);
    });
    await sender.connect({ cwd: "/sender", model: "fixture", rootSessionId: "root" });
    const registration = {
      cwd: "/child",
      model: "fixture",
      rootSessionId: "root",
      parentSessionId: "root",
    };
    await child.connect(registration, "retained-child");
    const target = text(child.sessionId);
    const received: string[] = [];
    child.on("message", (_from: SessionInfo, message: Message) => received.push(message.id));
    for (const [body, count] of [
      ["small", 64],
      ["x".repeat(960 * 1024), 8],
    ] as const) {
      assert.equal(await child.park(), true);
      const admitted: string[] = [];
      for (let index = 0; index < count; index++) {
        const result = await sender.send(target, { text: body });
        assert.equal(result.queued, true);
        admitted.push(result.id);
      }
      const waking = once(sender, "wake_request");
      await child.disconnect();
      const [recipient, requestId] = array(await waking);
      assert.equal(recipient, target);
      sender.respondWake(text(requestId), { status: "failed", reason: "Wake launcher failed" });
      await sender.listSessions(); // The negative result precedes the next send on this socket.

      const excess = await sender.send(target, { text: body });
      assert.equal(excess.accepted, false);
      assert.match(text(excess.reason), /queue is full/u);
      const [, retry] = wakes;
      assertDefined(retry);
      assert.equal(retry[0], target);
      assert.notEqual(retry[1], requestId);

      assert.equal((await sender.send(target, { text: body })).accepted, false);
      sender.respondWake(retry[1], { status: "requested" });
      await sender.listSessions();
      assert.equal(wakes.length, 2, "rejecting overflow does not queue another in-flight wake");
      wakes.length = 0;
      await child.connect(registration, target);
      await child.listSessions();
      assert.deepEqual(received.splice(0), admitted);
    }
  },
);

nodeTest("a silent unregistered socket expires without affecting registered peers", async (t) => {
  isolatedAgent(t);
  await startBroker(
    t,
    entry,
    preloadFlags(`import {Socket} from 'node:net';
      const timeout = Socket.prototype.setTimeout;
      Socket.prototype.setTimeout = function(ms, listener) {
        return timeout.call(this, ms === 5000 ? 50 : ms, listener);
      };`),
  );
  const active = new IntercomClient();
  deferCleanup(t, () => active.disconnect());
  await active.connect({ cwd: "/steady", model: "fixture" });
  const silent = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    silent.destroy();
  });
  await once(silent, "close", { signal: AbortSignal.timeout(1000) });
  assert.equal((await active.listSessions())[0]?.id, active.sessionId);
});

nodeTest("a stalled incumbent cannot keep the upgrade candidate's spawn claim", async (t) => {
  isolatedAgent(t);
  const old = await startBroker(
    t,
    release(t, "0.52.80"),
    preloadFlags(`import {Socket} from 'node:net';
      const timeout = Socket.prototype.setTimeout;
      Socket.prototype.setTimeout = function(ms, listener) {
        return timeout.call(this, ms === 5000 ? 0 : ms, listener);
      };`),
  );
  const active = new IntercomClient();
  deferCleanup(t, () => active.disconnect());
  await active.connect({ cwd: "/incumbent", model: "fixture" });
  const prepared = path.join(text(process.env.PI_CODING_AGENT_DIR), "handoff-prepared");
  const preload = `import { writeFileSync } from 'node:fs';
    ${beforeCandidateFrame("ready_to_commit", `writeFileSync(${JSON.stringify(prepared)}, ''); return true;`)}
    const timeout = Socket.prototype.setTimeout;
    const armed = new WeakSet();
    Socket.prototype.setTimeout = function(ms, listener) {
      const renewed = ms === 5000 && armed.has(this);
      if (ms === 5000) armed.add(this);
      return timeout.call(this, renewed ? 200 : ms, listener);
    };`;
  await assert.rejects(
    runNode(process.execPath, [...preloadFlags(preload), entry, "--replace-pid", String(old.pid)], {
      timeout: 12_000,
    }),
    /Broker upgrade preparation timed out/u,
  );
  assert.equal(existsSync(prepared), true, "the incumbent sent upgrade_prepared before stalling");
  assert.equal(existsSync(path.join(path.dirname(pidPath()), "broker.spawn.lock")), false);
  assert.equal((await active.listSessions())[0]?.id, active.sessionId);
});
