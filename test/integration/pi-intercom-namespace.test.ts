import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  closeSync,
  constants,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import {
  assertRecord,
  numberValue,
  readJson,
  record,
  records,
  text,
} from "../support/assertions.ts";
import { deferCleanup, killIfPresent } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { isolatedAgent } from "../support/pi-intercom-broker.ts";

const repo = process.cwd();

function launchOwner(t: TestContext, mode?: string) {
  const child = fork(
    new URL("../fixtures/intercom-spawn-owner.ts", import.meta.url),
    mode === undefined ? [] : [mode],
    {
      execArgv: [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let error = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    error += chunk.toString();
  });
  const closed = once(child, "close");
  deferCleanup(t, async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await closed;
  });
  return { child, closed, stderr: () => error };
}

async function candidatePid(runtime: string, launcher: ChildProcess): Promise<number> {
  const marker = path.join(runtime, "candidate.json");
  await waitFor(() => existsSync(marker), "native candidate's identity publication");
  const raw = record(readJson(marker));
  assert.equal(raw["launcher"], launcher.pid);
  return numberValue(raw["candidate"]);
}

async function stopBroker(pid: number, signal: NodeJS.Signals): Promise<void> {
  killIfPresent(pid, signal);
  await waitFor(() => !processAlive(pid), "owned broker exit");
}

function message(child: ChildProcess, match: (value: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("Peer IPC timeout")), 10000);
    const onMessage = (value: unknown) => {
      assertRecord(value);
      if (match(value)) {
        finish(undefined, value);
      }
    };
    const onExit = () => finish(new Error("Peer exited before IPC reply"));
    function finish(error?: Error, value?: Record<string, unknown>) {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error) {
        reject(error);
      } else {
        assert.ok(value);
        resolve(value);
      }
    }
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function request(child: ChildProcess, action: string, params = {}) {
  const reply = message(child, (value) => value["request"] === action);
  child.send({ request: action, action, ...params });
  const result = await reply;
  assert.equal(result["error"], undefined);
  return result["result"];
}

nodeTest(
  "broker startup ownership survives starter timeout and exit until publication",
  async (t) => {
    isolatedAgent(t);
    const runtime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const { child: launcher, closed: launcherExit } = launchOwner(t, "claim");
    let writer: number | undefined;
    let candidate: number | undefined;
    let replacement: net.Server | undefined;
    const pidFile = path.join(runtime, "broker.pid");
    try {
      const claim = path.join(runtime, "broker.spawn.lock");
      const pid = await candidatePid(runtime, launcher);
      candidate = pid;
      await waitFor(() => {
        if (!existsSync(claim)) {
          return false;
        }
        const published = Number.parseInt(readFileSync(claim, "utf8"), 10);
        return Number.isSafeInteger(published) && published > 0;
      }, "broker's native claim publication");
      assert.equal(
        Number.parseInt(readFileSync(claim, "utf8"), 10),
        candidate,
        "the broker owns startup, not its starter",
      );
      assert.ok(lstatSync(pidFile).isFIFO());
      await waitFor(() => {
        try {
          writer = openSync(pidFile, constants.O_WRONLY | constants.O_NONBLOCK);
          return true;
        } catch {
          return false;
        }
      }, "native broker reader opens the PID FIFO");
      const saved = readFileSync(claim, "utf8");
      unlinkSync(pidFile);
      assert.deepEqual(await launcherExit, [1, null], "starter times out and exits independently");
      assert.equal(readFileSync(claim, "utf8"), saved, "timeout cannot release the broker claim");
      const contender = launchOwner(t);
      assert.deepEqual(await contender.closed, [1, null]);
      assert.match(contender.stderr(), /Broker failed to start within timeout/);
      assert.equal(readFileSync(claim, "utf8"), saved, "live broker still excludes publication");
      assert.ok(writer !== undefined && launcher.pid !== undefined);
      writeFileSync(writer, String(launcher.pid)); // This starter is now a proven exited PID.
      closeSync(writer);
      writer = undefined;
      await waitFor(
        () => existsSync(pidFile) && !existsSync(claim),
        "broker bind and PID publication",
      );
      assert.equal(Number.parseInt(readFileSync(pidFile, "utf8"), 10), candidate);
      const socket = net.connect(path.join(runtime, "broker.sock"));
      await once(socket, "connect");
      socket.destroy();

      // Keep the old PID inode linked so replacement cannot accidentally reuse it.
      renameSync(pidFile, `${pidFile}.old`);
      writeFileSync(pidFile, "replacement PID record\n");
      replacement = net.createServer((connection) => connection.end());
      unlinkSync(path.join(runtime, "broker.sock"));
      replacement.listen(path.join(runtime, "broker.sock"));
      await once(replacement, "listening");
      const replacementIdentity = lstatSync(path.join(runtime, "broker.sock"));
      await stopBroker(pid, "SIGTERM");
      candidate = undefined;
      assert.equal(readFileSync(pidFile, "utf8"), "replacement PID record\n");
      assert.equal(lstatSync(path.join(runtime, "broker.sock")).ino, replacementIdentity.ino);
      const probe = net.connect(path.join(runtime, "broker.sock"));
      await once(probe, "connect");
      probe.destroy();
    } finally {
      if (writer !== undefined) {
        closeSync(writer);
      }
      if (candidate !== undefined && processAlive(candidate)) {
        await stopBroker(candidate, "SIGKILL");
      }
      await replacement?.[Symbol.asyncDispose]();
    }
  },
);

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

nodeTest("a delayed candidate cannot replace the winner after its starter dies", async (t) => {
  isolatedAgent(t);
  const runtime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  const { child: launcher, closed: launcherExit } = launchOwner(t, "delay");
  let candidate: number | undefined;
  let winner: number | undefined;
  const pidFile = path.join(runtime, "broker.pid");
  try {
    const pid = await candidatePid(runtime, launcher);
    candidate = pid;
    assert.equal(existsSync(path.join(runtime, "broker.spawn.lock")), false);
    launcher.kill("SIGKILL");
    await launcherExit;
    assert.deepEqual(await launchOwner(t).closed, [0, null]);
    const saved = readFileSync(pidFile, "utf8");
    winner = Number.parseInt(saved, 10);
    const socketIdentity = lstatSync(path.join(runtime, "broker.sock"));
    process.kill(pid, "SIGCONT");
    await waitFor(() => !processAlive(pid), "delayed candidate refuses takeover");
    candidate = undefined;
    assert.equal(readFileSync(pidFile, "utf8"), saved);
    assert.equal(lstatSync(path.join(runtime, "broker.sock")).ino, socketIdentity.ino);
    const socket = net.connect(path.join(runtime, "broker.sock"));
    await once(socket, "connect");
    socket.destroy();
  } finally {
    if (candidate !== undefined && processAlive(candidate)) {
      await stopBroker(candidate, "SIGKILL");
    }
    if (winner !== undefined && processAlive(winner)) {
      await stopBroker(winner, "SIGTERM");
    }
  }
});

nodeTest(
  "shared runtime routes across agent directories, working directories and temporary roots",
  async (t) => {
    isolatedAgent(t);
    const home = text(process.env["HOME"]);
    const runtime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const agentA = path.join(home, "agent-a");
    const agentB = path.join(home, "agent-b");
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    const tmpA = path.join(home, "tmp-a");
    const tmpB = path.join(home, "tmp-b");
    for (const directory of [agentA, agentB, cwdA, cwdB, tmpA, tmpB]) {
      mkdirSync(directory, { recursive: true });
    }
    const peers: ChildProcess[] = [];
    let warnings = "";
    try {
      const start = (agentDir: string, cwd: string, tmp: string, session: string) => {
        const child = fork(path.join(repo, "test/fixtures/intercom-namespace-peer.ts"), [session], {
          cwd,
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
          execArgv: [],
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          warnings += chunk.toString();
        });
        peers.push(child);
        return child;
      };
      const first = start(agentA, cwdA, tmpA, "native-session-a");
      const firstReady = message(first, (value) => value["event"] === "ready");
      const second = start(agentB, cwdB, tmpB, "native-session-b");
      const [readyA, readyB] = await Promise.all([
        firstReady,
        message(second, (value) => value["event"] === "ready"),
      ]);
      const brokerPid = Number.parseInt(readFileSync(path.join(runtime, "broker.pid"), "utf8"), 10);
      const sessions = records(await request(first, "list"));
      assert.deepEqual(
        new Map(sessions.map((peer) => [peer["id"], peer["cwd"]])),
        new Map([
          [text(readyA["id"]), realpathSync(cwdA)],
          [text(readyB["id"]), realpathSync(cwdB)],
        ]),
      );
      const ambiguous = await request(first, "send", { to: "duplicate-worker", text: "ambiguous" });
      assertRecord(ambiguous);
      assert.equal(ambiguous["accepted"], false);
      assert.match(text(ambiguous["reason"]), /Multiple sessions named/);
      const received = message(second, (value) => value["event"] === "received");
      const receipt = await request(first, "send", { to: readyB["id"], text: "exact native peer" });
      assertRecord(receipt);
      assert.equal(receipt["accepted"], true);
      assert.equal(receipt["delivered"], true);
      const delivery = await received;
      assertRecord(delivery["from"]);
      assert.equal(delivery["from"]["id"], readyA["id"]);
      assertRecord(delivery["message"]);
      assertRecord(delivery["message"]["content"]);
      assert.equal(delivery["message"]["content"]["text"], "exact native peer");
      assert.equal(lstatSync(path.join(runtime, "broker.sock")).mode & 0o777, 0o600);

      const duplicate = spawn(
        process.execPath,
        [path.join(repo, "src/pi-intercom/broker/broker.ts")],
        {
          env: { ...process.env, PI_CODING_AGENT_DIR: agentB },
          stdio: "pipe",
        },
      );
      let duplicateError = "";
      duplicate.stderr.on("data", (chunk: Buffer) => {
        duplicateError += chunk.toString();
      });
      assert.deepEqual(await once(duplicate, "close"), [1, null]);
      assert.match(duplicateError, /already running; refusing to replace/);
      await request(first, "list");
      assert.equal(
        Number.parseInt(readFileSync(path.join(runtime, "broker.pid"), "utf8"), 10),
        brokerPid,
      );
      // The owner is known live and has processed traffic before its socket becomes unreachable.
      unlinkSync(path.join(runtime, "broker.sock"));
      const refused = start(agentB, cwdB, tmpB, "cannot-take-over");
      assert.deepEqual(await once(refused, "close"), [1, null]);
      assert.match(warnings, /may still own accepted work.*refusing to spawn a second broker/);
      assert.equal(
        Number.parseInt(readFileSync(path.join(runtime, "broker.pid"), "utf8"), 10),
        brokerPid,
      );
      process.kill(brokerPid, 0);
      await request(first, "list");
    } finally {
      await Promise.all(
        peers.map(async (child) => {
          if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            await exited;
          }
        }),
      );
      const owner = readBrokerOwner(path.join(runtime, "broker.pid"));
      if (owner.kind === "live") {
        await stopBroker(owner.pid, "SIGTERM");
      }
    }
  },
);
