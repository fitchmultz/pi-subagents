import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { lastRequest, LastMessageRequests } from "../../src/pi-intercom/broker/client-last.ts";
import { BrokerConnection, PendingRequests } from "../../src/pi-intercom/broker/connection.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { MAX_FRAME_SIZE_BYTES, sessionListFrames } from "../../src/pi-intercom/broker/framing.ts";
import { LastMessageRelay } from "../../src/pi-intercom/broker/last.ts";
import { ParkedSessions, type ParkablePeer } from "../../src/pi-intercom/broker/parked.ts";
import {
  isBrokerPidReused,
  observeBrokerOwner,
  readBrokerOwner,
} from "../../src/pi-intercom/broker/pid.ts";
import { acquireSpawnClaim, isSpawnClaimActive } from "../../src/pi-intercom/broker/spawn-claim.ts";
import { PUBLISH_LIVENESS_STALE_MS } from "../../src/pi-intercom/devices.ts";
import { json, text } from "../support/assertions.ts";

function transport(t: TestContext) {
  const socket = new Socket();
  const frames: ReturnType<typeof json>[] = [];
  t.mock.method(socket, "write", (chunk: Buffer) => {
    frames.push(json(chunk.subarray(4).toString()));
    return true;
  });
  t.after(() => {
    socket.destroy();
  });
  return { socket, frames };
}

nodeTest("oversized spawn claims stay uncertain even with a dead PID prefix", (t) => {
  const directory = mkdtempSync(join(text(process.env["HOME"]), "claims-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "broker.spawn.lock");
  const oversized = "2147483647\n1\n".padEnd(4097, "x");
  writeFileSync(file, oversized);
  assert.equal(isSpawnClaimActive(file), true);
  assert.equal(acquireSpawnClaim(file), undefined);
  assert.equal(readFileSync(file, "utf8"), oversized);
});

nodeTest("Android broker ownership retires prior boots even for hidden, reused PIDs", async (t) => {
  const directory = mkdtempSync(join(text(process.env["HOME"]), "claims-"));
  const pidFile = join(directory, "broker.pid");
  const claimFile = join(directory, "broker.spawn.lock");
  const pid = 2000000000;
  const boot = "11111111-2222-4333-8444-555555555555";
  const previous = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  let localBoot: string | undefined;
  const realRead = fs.readFileSync;
  t.mock.property(process, "platform", "android");
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] !== "/proc/sys/kernel/random/boot_id") {
      return realRead(...args);
    }
    if (localBoot === undefined) {
      throw Object.assign(new Error("boot ID unavailable"), { code: "ENOENT" });
    }
    return `${localBoot}\n`;
  });
  const kill = t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("PID not visible"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });

  // The unavailable-boot control must run before the valid kernel UUID is memoized.
  for (const [label, current, saved, retired] of [
    ["unavailable boot", undefined, previous, false],
    ["same boot", boot, boot, false],
    ["malformed saved boot", boot, "not-a-uuid", false],
    ["previous boot", boot, previous, true],
  ] as const) {
    localBoot = current;
    for (const birth of [`Fri Dec 4 12:10:00 2026 ${pid}\n`, ""]) {
      const context = `${label}, ${birth === "" ? "clock only" : "birth and clock"}`;
      const payload = `${birth}clock ${saved} time:[42] 100\nversion 1.2.3\n`;
      const record = `${pid}\n${payload}`;
      const claim = `${pid}\n1\n${payload}`;
      writeFileSync(pidFile, record);
      writeFileSync(claimFile, claim);

      const probes = kill.mock.callCount();
      const read = readBrokerOwner(pidFile).kind;
      const observed = (await observeBrokerOwner(pidFile)).kind;
      const active = isSpawnClaimActive(claimFile);
      const release = acquireSpawnClaim(claimFile);
      try {
        const owner = retired ? "absent" : "uncertain";
        assert.deepEqual(
          [read, observed, active, release !== undefined],
          [owner, owner, !retired, retired],
          context,
        );
        const actual = readFileSync(claimFile, "utf8");
        if (retired) {
          assert.equal(actual.split("\n")[0], String(process.pid), context);
          assert.equal(isBrokerPidReused(pid, record), true, context);
          // An interrupted Android exchange can leave the candidate under the incumbent's filename.
          assert.equal(isBrokerPidReused(pid + 1, record), false, context);
          assert.equal(kill.mock.callCount(), probes, context);
        } else {
          assert.equal(actual, claim, context);
        }
      } finally {
        release?.();
      }
    }
  }
  assert.ok(
    kill.mock.calls.every(({ arguments: [target, signal] }) => target === pid && signal === 0),
  );
});

nodeTest(
  "last-message relay routes legacy parked children through their main and stops at closed writers",
  (t) => {
    const from = transport(t);
    const via = transport(t);
    const session = { cwd: ".", model: "fixture", rootSessionId: "root" };
    const child = { ...session, id: "child", parentSessionId: "root" };
    const fromInfo = { ...session, id: "requester", parentSessionId: "root" };
    const owner = { ...session, id: "owner" };
    const relay = new LastMessageRelay(
      new Map([
        [
          fromInfo.id,
          { info: fromInfo, socket: from.socket, lastMessages: true, receiptReads: false },
        ],
        [
          child.id,
          {
            info: child,
            socket: undefined,
            parked: { kind: "parked" },
            lastMessages: false,
            receiptReads: false,
          },
        ],
        [owner.id, { info: owner, socket: via.socket, lastMessages: true, receiptReads: false }],
      ]),
    );
    const input = { requestId: "request", to: child.id, query: {} };
    const reader = () => ({
      info: owner,
      socket: via.socket,
      lastMessages: true,
      receiptReads: false,
    });
    assert.throws(
      () => relay.request(fromInfo.id, { ...input, requestId: "x".repeat(257) }, reader),
      /Invalid last message request/u,
    );
    relay.request(fromInfo.id, { ...input, query: { messageId: undefined } }, reader);
    const token = text(via.frames[0]?.["requestId"]);
    assert.deepEqual(via.frames[0]?.["parked"], child);

    from.socket.end();
    relay.respond(owner.id, { requestId: token, result: { error: "answer" } });
    relay.request(fromInfo.id, input, reader);
    assert.deepEqual(from.frames, []);
    assert.equal(via.frames.length, 1);

    const requester = transport(t);
    const direct = new LastMessageRelay(
      new Map([
        [fromInfo.id, { ...reader(), info: fromInfo, socket: requester.socket }],
        [owner.id, reader()],
      ]),
    );
    via.socket.end();
    direct.request(fromInfo.id, { ...input, to: owner.id }, () => undefined);
    assert.equal(via.frames.length, 1);
    assert.deepEqual(requester.frames, [
      {
        type: "last_response",
        requestId: input.requestId,
        result: { error: "Recipient disconnected before last-message read" },
      },
    ]);
  },
);

nodeTest("device lead snapshots discard ending publishers before ping or acknowledgement", (t) => {
  const configDir = join(text(process.env["HOME"]), "broker-sockets");
  mkdirSync(join(configDir, "intercom"), { recursive: true });
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const previous = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = configDir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previous;
    }
  });
  writeFileSync(
    join(configDir, "intercom", "config.json"),
    JSON.stringify({
      device: "home",
      otherDevices: ["away"],
      passiveDevices: ["away"],
    }),
  );
  const devices = new DeviceLeads(new Map());
  t.after(() => devices.stop());
  const { socket, frames } = transport(t);
  const leadSignals = { refs: ["a".repeat(64)], dependencies: [] };
  const reader = { lead: { paths: [], devices: ["away"], signals: leadSignals } };
  const publish = { type: "publish-leads", version: 1, origin: "away" };
  devices.receive(socket, {
    ...publish,
    row: { id: "remote", cwd: ".", model: "pi", leadSignals },
  });
  devices.receive(socket, publish);
  assert.equal(devices.matches(reader)[0]?.id, "remote@away");
  assert.deepEqual(frames, [{ type: "published" }]);
  const invalid = transport(t);
  devices.receive(invalid.socket, { ...publish, row: { id: "incomplete" } });
  assert.equal(invalid.socket.destroyed, true);
  assert.equal(socket.destroyed, false);
  assert.equal(devices.matches(reader)[0]?.id, "remote@away");
  socket.end();
  now += PUBLISH_LIVENESS_STALE_MS;
  assert.deepEqual(devices.matches(reader), []);
  devices.receive(socket, { ...publish, ping: true });
  devices.receive(socket, publish);
  assert.deepEqual(frames, [{ type: "published" }]);
});

nodeTest("non-stream lists and empty stream trailers obey the frame limit", () => {
  const big = "x".repeat(MAX_FRAME_SIZE_BYTES);
  assert.throws(
    () => sessionListFrames("list", [{ id: "peer", cwd: big, model: "fixture" }], false),
    /message too large/u,
  );
  assert.throws(() => sessionListFrames(big, [], true), /message too large/u);
});

nodeTest(
  "last-message reads reject malformed parked identities and preserve transport errors",
  async (t) => {
    const request = { requestId: "r", from: { id: "peer", cwd: ".", model: "pi" }, query: {} };
    assert.equal(lastRequest(request).parked, undefined);
    assert.deepEqual(lastRequest({ ...request, parked: request.from }).parked, request.from);
    for (const parked of [null, "", { id: "child", cwd: "." }]) {
      assert.throws(() => lastRequest({ ...request, parked }), /Invalid last-message request/);
    }

    const { socket } = transport(t);
    const failure = Object.assign(new Error("broken writer"), { code: "EPIPE" });
    t.mock.method(socket, "write", () => {
      throw failure;
    });
    const requests = new LastMessageRequests(1000);
    await assert.rejects(
      requests.last(socket, "peer", {}, { lastMessages: true, receiptReads: false }),
      (error: unknown) => error === failure,
    );
  },
);

nodeTest("intentional connection close absorbs late socket errors", async (t) => {
  const { socket, frames } = transport(t);
  const errors: Readonly<Error>[] = [];
  const closed: { message: string; expected: boolean }[] = [];
  const connection = new BrokerConnection(socket, {
    message: () => undefined,
    error: (error) => errors.push(error),
    closed: (error, expected) => closed.push({ message: error.message, expected }),
  });
  const registration = connection.start({ type: "register" }, 1000);
  connection.confirmRegistration();
  assert.equal(await registration, "registered");
  const closing = connection.disconnect();
  socket.destroy(new Error("reset during unregister"));
  await closing;
  assert.deepEqual(
    frames.map((frame) => frame["type"]),
    ["register", "unregister"],
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(closed, [{ message: "Client disconnected", expected: true }]);
});

nodeTest("a duplicate pending key cannot replace another request or shorten its deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = new PendingRequests();
  const rejected: string[] = [];
  const first = { reject: (error: Readonly<Error>) => rejected.push(error.message) };
  pending.set("id", first, 50, () => new Error("first timeout"));
  assert.throws(
    () =>
      pending.set(
        "id",
        { reject: () => assert.fail("duplicate settled") },
        10,
        () => new Error("duplicate timeout"),
      ),
    /Duplicate pending request/,
  );
  t.mock.timers.tick(10);
  assert.equal(pending.get("id"), first);
  assert.deepEqual(rejected, []);
  t.mock.timers.tick(40);
  assert.deepEqual(rejected, ["first timeout"]);
  assert.equal(pending.get("id"), undefined);
});

nodeTest("parking releases the closed socket without replacing the indexed peer", (t) => {
  const { socket } = transport(t);
  const peer: ParkablePeer = {
    info: { id: "child", cwd: ".", model: "fixture" },
    parking: true,
    lastMessages: true,
    receiptReads: true,
    wakeNotices: false,
    wakeResults: false,
    socket,
  };
  const sessions = new Map([[peer.info.id, peer]]);
  const parking = new ParkedSessions(sessions, () => assert.fail("unsolicited delivery"));
  parking.handle(socket, peer.info.id, { type: "park" });
  socket.destroy();
  assert.equal(parking.closed(peer.info.id), true);
  assert.equal(peer.parked?.kind, "parked");
  assert.equal(peer.socket, undefined);
  assert.equal(sessions.get(peer.info.id), peer);
});

nodeTest("last and receipt timeouts cancel once only on writable capable sockets", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = new LastMessageRequests(50);

  // 1. Timeout sends one last_cancel; late abort does not duplicate it.
  {
    const { socket, frames } = transport(t);
    const controller = new AbortController();
    const read = requests.last(
      socket,
      "peer",
      {},
      { lastMessages: true, lastCancel: true, receiptReads: true },
      controller.signal,
    );
    t.mock.timers.tick(50);
    await assert.rejects(read, { message: "Last-message read timed out" });
    controller.abort();
    assert.deepEqual(
      frames.map((frame) => frame["type"]),
      ["last_request", "last_cancel"],
    );
    assert.equal(frames[1]?.["requestId"], frames[0]?.["requestId"]);
  }

  // 2. Receipt timeout also sends one last_cancel when capable.
  {
    const { socket, frames } = transport(t);
    const receipt = requests.receipt(
      socket,
      "peer",
      { rootSessionId: "root-1", messageId: "msg-1" },
      { lastMessages: true, lastCancel: true, receiptReads: true },
    );
    t.mock.timers.tick(50);
    await assert.rejects(receipt, { message: "Last-message read timed out" });
    assert.deepEqual(
      frames.map((frame) => frame["type"]),
      ["last_request", "last_cancel"],
    );
    assert.equal(frames[1]?.["requestId"], frames[0]?.["requestId"]);
  }

  // 3. Explicit abort sends one last_cancel; ticking past the deadline does not duplicate it.
  {
    const { socket, frames } = transport(t);
    const controller = new AbortController();
    const read = requests.last(
      socket,
      "peer",
      {},
      { lastMessages: true, lastCancel: true, receiptReads: true },
      controller.signal,
    );
    controller.abort();
    await assert.rejects(read, { message: "Last-message read cancelled" });
    t.mock.timers.tick(50);
    assert.deepEqual(
      frames.map((frame) => frame["type"]),
      ["last_request", "last_cancel"],
    );
  }

  // 4. Legacy brokers without lastCancel receive no last_cancel frame on timeout.
  {
    const { socket, frames } = transport(t);
    const read = requests.last(socket, "peer", {}, { lastMessages: true, receiptReads: false });
    t.mock.timers.tick(50);
    await assert.rejects(read, { message: "Last-message read timed out" });
    assert.deepEqual(
      frames.map((frame) => frame["type"]),
      ["last_request"],
    );
  }

  // 5. A destroyed socket skips last_cancel on timeout without writing after close.
  {
    const { socket, frames } = transport(t);
    const errors: unknown[] = [];
    socket.on("error", (error) => errors.push(error));
    const read = requests.last(
      socket,
      "peer",
      {},
      { lastMessages: true, lastCancel: true, receiptReads: true },
    );
    socket.destroy();
    t.mock.timers.tick(50);
    await assert.rejects(read, { message: "Last-message read timed out" });
    assert.deepEqual(
      frames.map((frame) => frame["type"]),
      ["last_request"],
    );
    assert.deepEqual(errors, []);
  }
});
