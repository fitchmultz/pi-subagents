import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import * as fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { record } from "../support/assertions.ts";
import {
  agentObservationSocketPath,
  getBrokerRuntimeDir,
  getBrokerSocketPath,
  isOwnedBrokerSocket,
  prepareBrokerSocketPath,
  preparePrivateSocketPath,
  reapStaleObservationSockets,
} from "../../src/pi-intercom/broker/paths.ts";

function restoreEnvironment(t: TestContext): void {
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, original);
  });
}

nodeTest("default socket is pure, UID-scoped and independent of all session directories", (t) => {
  restoreEnvironment(t);
  t.mock.property(process, "platform", "linux");
  delete process.env.PI_INTERCOM_RUNTIME_DIR;
  const uid = t.mock.property(process, "getuid", () => 501);
  for (const root of ["/first", "/second"]) {
    process.env.HOME = root;
    process.env.PI_CODING_AGENT_DIR = `${root}/agent`;
    process.env.TMPDIR = `${root}/tmp`;
    assert.equal(getBrokerSocketPath(), "/tmp/pi-intercom-501/broker.sock");
  }
  uid.mock.mockImplementation(() => 502);
  assert.equal(getBrokerSocketPath(), "/tmp/pi-intercom-502/broker.sock");
});

nodeTest("Android defaults to its shared Termux prefix rather than session HOME or TMPDIR", (t) => {
  restoreEnvironment(t);
  t.mock.property(process, "platform", "android");
  t.mock.property(process, "getuid", () => 10442);
  delete process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PREFIX = "/data/data/com.termux/files/usr";
  for (const root of ["/first", "/second"]) {
    process.env.HOME = root;
    process.env.PI_CODING_AGENT_DIR = `${root}/agent`;
    process.env.TMPDIR = `${root}/tmp`;
    assert.equal(
      getBrokerSocketPath(),
      "/data/data/com.termux/files/usr/tmp/pi-intercom-10442/broker.sock",
    );
  }
  delete process.env.PREFIX;
  process.env.TMPDIR = "/native-android-tmp";
  assert.equal(getBrokerSocketPath(), "/native-android-tmp/pi-intercom-10442/broker.sock");
});

nodeTest(
  "explicit runtime namespace binds observation and isolates without fallback",
  async (t) => {
    restoreEnvironment(t);
    using root = fs.mkdtempDisposableSync(
      join(process.platform === "android" ? tmpdir() : "/tmp", "ic-"),
    );
    const runtimeDir = join(root.path, "isolated");
    process.env.PI_INTERCOM_RUNTIME_DIR = runtimeDir;
    const socketPath = preparePrivateSocketPath(agentObservationSocketPath("test-namespace"));
    const server = net.createServer();
    try {
      server.listen(socketPath);
      await once(server, "listening");
      assert.equal(isOwnedBrokerSocket(socketPath), true);
      const link = join(root.path, "link");
      fs.symlinkSync(socketPath, link);
      assert.equal(isOwnedBrokerSocket(link), false);
    } finally {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    }
    assert.equal(getBrokerRuntimeDir(), runtimeDir);
    assert.equal(getBrokerSocketPath(), join(runtimeDir, "broker.sock"));
    assert.equal(fs.existsSync(runtimeDir), false, "path lookup does not publish a directory");
    for (const invalid of ["relative", "", `/tmp/${"long/".repeat(30)}`]) {
      process.env.PI_INTERCOM_RUNTIME_DIR = invalid;
      assert.throws(() => getBrokerSocketPath(), /absolute short Unix socket directory/);
    }
  },
);

function observationRuntime(t: TestContext): string {
  restoreEnvironment(t);
  const root = fs.mkdtempDisposableSync(
    join(process.platform === "android" ? tmpdir() : "/tmp", "ic-"),
  );
  t.after(() => root.remove());
  process.env.PI_INTERCOM_RUNTIME_DIR = join(root.path, "ic");
  return root.path;
}

async function leaveSocket(path: string): Promise<void> {
  // Closing unlinks the original name. Renaming first leaves a real, unbound socket.
  const staging = `${path}.tmp`;
  await using server = net.createServer().listen(staging);
  await once(server, "listening");
  fs.renameSync(staging, path);
}

nodeTest(
  "the observation sweep removes only old, refused sockets and leaves live listeners reachable",
  { skip: process.platform === "win32" },
  async (t) => {
    observationRuntime(t);
    const stale = preparePrivateSocketPath(agentObservationSocketPath("dead"));
    const fresh = agentObservationSocketPath("fresh");
    const live = agentObservationSocketPath("live");
    const unrelated = join(dirname(stale), "other.sock");
    await leaveSocket(stale);
    await leaveSocket(fresh);
    await leaveSocket(unrelated);
    await using server = net.createServer((socket) => socket.end()).listen(live);
    await once(server, "listening");
    fs.utimesSync(stale, 1, 1);
    fs.utimesSync(live, 1, 1);
    fs.utimesSync(unrelated, 1, 1);

    await reapStaleObservationSockets();
    assert.equal(fs.existsSync(stale), false);
    assert.ok(fs.lstatSync(fresh).isSocket());
    assert.ok(fs.lstatSync(unrelated).isSocket());
    const client = net.connect(live);
    await once(client, "connect");
    client.destroy();
  },
);

async function sweepWithProbe(onProbe: (socket: net.Socket) => void): Promise<void> {
  const probes = channel("net.client.socket");
  const observe = (message: unknown) => {
    const { socket } = record(message);
    assert.ok(socket instanceof net.Socket);
    onProbe(socket);
  };
  probes.subscribe(observe);
  try {
    await reapStaleObservationSockets();
  } finally {
    probes.unsubscribe(observe);
  }
}

nodeTest(
  "a missing observation socket during connect is not evidence of refusal",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = observationRuntime(t);
    const stale = preparePrivateSocketPath(agentObservationSocketPath("missing"));
    await leaveSocket(stale);
    fs.utimesSync(stale, 1, 1);
    const moved = join(root, "moved");
    let code: string | undefined;
    await sweepWithProbe((socket) => {
      fs.renameSync(stale, moved);
      socket.once("error", (error: NodeJS.ErrnoException) => {
        code = error.code;
        // Restore the same inode and mtime so only the probe result can protect it.
        fs.renameSync(moved, stale);
      });
    });
    assert.equal(code, "ENOENT");
    assert.ok(fs.lstatSync(stale).isSocket());
  },
);

nodeTest(
  "a live replacement published during a refused observation probe survives cleanup",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = observationRuntime(t);
    const stale = preparePrivateSocketPath(agentObservationSocketPath("replaced"));
    await leaveSocket(stale);
    fs.utimesSync(stale, 1, 1);
    const next = join(root, "next");
    await using server = net.createServer((socket) => socket.end()).listen(next);
    await once(server, "listening");
    fs.utimesSync(next, 1, 1);
    const replacement = fs.lstatSync(next);
    // Replace the pathname after the kernel refuses the probe, before the sweep resumes.
    let code: string | undefined;
    await sweepWithProbe((socket) => {
      socket.once("error", (error: NodeJS.ErrnoException) => {
        code = error.code;
        fs.renameSync(next, stale);
      });
    });
    assert.equal(code, "ECONNREFUSED");
    assert.equal(fs.lstatSync(stale).ino, replacement.ino);
    const client = net.connect(stale);
    await once(client, "connect");
    client.destroy();
  },
);

nodeTest(
  "runtime preparation rejects files, symlinks and foreign owners; owned directory is private",
  (t) => {
    restoreEnvironment(t);
    const runtimeDir = join(process.env.HOME ?? "", "unsafe");
    process.env.PI_INTERCOM_RUNTIME_DIR = runtimeDir;
    t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
    fs.writeFileSync(runtimeDir, "blocked");
    assert.throws(() => prepareBrokerSocketPath());
    fs.unlinkSync(runtimeDir);
    fs.symlinkSync(dirname(runtimeDir), runtimeDir);
    assert.throws(() => prepareBrokerSocketPath(), /Unsafe intercom socket directory/);
    fs.unlinkSync(runtimeDir);
    fs.mkdirSync(runtimeDir, { mode: 0o755 });
    const uid = t.mock.property(process, "getuid", () => fs.statSync(runtimeDir).uid + 1);
    assert.throws(() => prepareBrokerSocketPath(), /Unsafe intercom socket directory/);
    uid.mock.restore();
    fs.chmodSync(runtimeDir, 0o755);
    assert.equal(prepareBrokerSocketPath(), join(runtimeDir, "broker.sock"));
    const repaired = fs.statSync(runtimeDir, { bigint: true });
    assert.equal(repaired.mode & 0o777n, 0o700n);
    assert.equal(prepareBrokerSocketPath(), join(runtimeDir, "broker.sock"));
    assert.equal(fs.statSync(runtimeDir, { bigint: true }).ctimeNs, repaired.ctimeNs);
  },
);
