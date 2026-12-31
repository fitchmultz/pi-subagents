import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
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
import {
  entry,
  runNode,
  pidPath,
  preloadFlags,
  isolatedAgent,
  waitForBrokerOutput,
  startBroker,
} from "../support/pi-intercom-broker.ts";

async function checkoutBuild() {
  const root = process.cwd();
  const version = text(json(readFileSync("package.json", "utf8"))["version"]);
  if (!existsSync(".git")) {
    return { root, version };
  }
  const commit = (await runNode("git", ["rev-parse", "HEAD"])).stdout.trim();
  return { root, version, commit };
}

function release(t: TestContext, version: string, commit?: string): string {
  const dir = mkdtempSync(path.join(text(process.env["HOME"]), "broker-release-"));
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
        received.push(record(message)["id"]),
      );
      await child.connect(registration, id);
      await child.listSessions(); // All retained messages precede this response.
      assert.deepEqual(received, [expected]);
      await child.disconnect();
    },
  };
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
  const marker = path.join(text(process.env["PI_CODING_AGENT_DIR"]), name);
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
    pause: `fs.writeFileSync(${JSON.stringify(`${marker}.tmp`)}, String(process.pid));
      fs.renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)});
      fs.readFileSync(${JSON.stringify(fifo)});`,
    reached: () => waitFor(() => existsSync(marker), name),
    resume: () => {
      writeFileSync(fifo, "resume");
      resumed = true;
    },
  };
}

function configuredUpgrade(args: string[], preload: string, timeout = 12_000) {
  const configDir = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ brokerArgs: args }));
  const upgrade = runNode(process.execPath, [...preloadFlags(preload), entry, "--upgrade"], {
    timeout,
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

function beforeCandidateFrame(
  frame: "ready_to_commit" | "publication_ack" | "broker_status",
  action: string,
) {
  const prefix = `{"type":"${frame}"${frame === "broker_status" ? "," : "}"}`;
  return `import { Socket } from 'node:net';
    const write = Socket.prototype.write;
    Socket.prototype.write = function(frame, ...args) {
      if (Buffer.isBuffer(frame) && frame.subarray(4).toString().startsWith(${JSON.stringify(prefix)})) {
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
  const dir = text(process.env["PI_CODING_AGENT_DIR"]);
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
  const attempts = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "replace-attempts");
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
    const first = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "failed-once");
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
  const version = text(json(readFileSync("package.json", "utf8"))["version"]);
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
    assert.equal(receipt["status"], "upgraded");
    assert.notEqual(receipt["pid"], old.pid);
    assert.notEqual(receipt["pid"], candidatePid);
    stopReplacement(t, numberValue(receipt["pid"]));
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
    const marker = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "switch");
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
      assert.equal(receipt["status"], "upgraded");
      assert.equal(receipt["pid"], candidate.child.pid);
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
    const version = text(json(readFileSync("package.json", "utf8"))["version"]);
    const script = release(t, version, "a".repeat(40));
    const marker = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "replacement-attempt");
    const config = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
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
      const version = text(json(readFileSync("package.json", "utf8"))["version"]);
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
      const version = text(json(readFileSync("package.json", "utf8"))["version"]);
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
      const pid = numberValue(receipt["pid"]);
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

for (const exhaustBudget of [false, true]) {
  nodeTest(
    `same-version upgrade ${exhaustBudget ? "times out at its deadline" : "waits for a delayed successor status"}`,
    async (t) => {
      isolatedAgent(t);
      const { version, commit } = await checkoutBuild();
      assertDefined(commit);
      const old = await startBroker(
        t,
        release(t, version, (commit[0] === "a" ? "b" : "a").repeat(40)),
      );
      const exited = once(old, "exit");
      const lock = path.join(path.dirname(pidPath()), "broker.spawn.lock");
      const reply = await brokerGate(t, "successor status reply");
      const publication = exhaustBudget
        ? await brokerGate(t, "candidate publication ack")
        : undefined;
      const flags = preloadFlags(
        `import fs from 'node:fs'; ${beforeCandidateFrame("broker_status", reply.pause)}`,
      );
      if (publication !== undefined) {
        flags.push(
          ...preloadFlags(
            `import fs from 'node:fs'; ${beforeCandidateFrame("publication_ack", publication.pause)}`,
          ),
        );
      }
      // A fresh 8s read after spending 2.5s before publication would hit this
      // watchdog instead of reporting the upgrade's own timeout.
      const upgrade = configuredUpgrade(flags, "", 9_750);
      if (publication !== undefined) {
        await publication.reached();
        await delay(2_500);
        publication.resume();
      }
      await reply.reached();
      const pid = Number(readFileSync(reply.marker, "utf8"));
      try {
        assert.notEqual(pid, old.pid);
        assert.equal(Number.parseInt(readFileSync(pidPath(), "utf8"), 10), pid);
        assert.equal(existsSync(lock), false);
        assert.deepEqual(await exited, [0, null]);
        if (exhaustBudget) {
          await assert.rejects(upgrade, /Broker status timed out/);
        } else {
          await delay(1_250); // The successor already has the real request.
        }
      } finally {
        reply.resume();
        stopReplacement(t, pid);
      }
      if (!exhaustBudget) {
        assert.deepEqual(json((await upgrade).stdout), {
          status: "upgraded",
          previousVersion: version,
          version,
          commit,
          root: process.cwd(),
          pid,
        });
      }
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
    assert.equal(client.brokerVersion, json(readFileSync("package.json", "utf8"))["version"]);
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
    const dir = text(process.env["PI_CODING_AGENT_DIR"]);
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
      assert.equal(client.brokerVersion, json(readFileSync("package.json", "utf8"))["version"]);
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
    const dir = text(process.env["PI_CODING_AGENT_DIR"]);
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
    assert.equal(parsed["status"], "upgraded");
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
  const dir = text(process.env["PI_CODING_AGENT_DIR"]);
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
    owner.includes(`version ${text(json(readFileSync("package.json", "utf8"))["version"])}\n`),
  );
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
  const prepared = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "handoff-prepared");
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
