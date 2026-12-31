import "../support/isolated-home.ts";
import { test as nodeTest, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { resolveIntercomPresenceName } from "../../src/pi-intercom/identity.ts";

function configFile(t: TestContext, content: Readonly<Record<string, unknown>>): string {
  const previous = process.env["PI_CODING_AGENT_DIR"];
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-config-"));
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    if (previous === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previous;
    }
  });
  mkdirSync(path.join(agentDir, "intercom"), { recursive: true });
  const file = path.join(agentDir, "intercom", "config.json");
  writeFileSync(file, JSON.stringify(content));
  return file;
}

nodeTest("retired UI and enabled settings do not disable ordinary messaging", (t) => {
  configFile(t, {
    enabled: false,
    shortcut: "ctrl+shift+k",
    replyHint: false,
    askTimeoutMs: 120000,
    confirmSend: true,
  });
  const config = loadConfig();
  assert.equal(config.brokerCommand, process.execPath);
  assert.deepEqual(config.brokerArgs, []);
  assert.equal(config.confirmSend, true);
  assert.equal(config.sendTimeoutMs, 8_000);
  assert.equal(config.listTimeoutMs, 5_000);
  assert.equal("enabled" in config, false);
  assert.equal("shortcut" in config, false);
  assert.equal("replyHint" in config, false);
  assert.equal("askTimeoutMs" in config, false);
  assert.equal(config.device, undefined);
  assert.deepEqual(config.otherDevices, [], "no device is reachable until one is configured");
  assert.deepEqual(config.passiveDevices, []);
  assert.equal(config.publishLeads, false);
});

nodeTest("broker deadlines accept positive integers and clamp to Node's timer limit", (t) => {
  const file = configFile(t, { sendTimeoutMs: 900_000, listTimeoutMs: 1 });
  assert.equal(loadConfig().sendTimeoutMs, 900_000);
  assert.equal(loadConfig().listTimeoutMs, 1);

  writeFileSync(
    file,
    JSON.stringify({ sendTimeoutMs: Number.MAX_SAFE_INTEGER, listTimeoutMs: 2_147_483_647 }),
  );
  const { sendTimeoutMs, listTimeoutMs } = loadConfig();
  assert.equal(sendTimeoutMs, 2_147_483_647);
  assert.equal(listTimeoutMs, 2_147_483_647);
});

nodeTest("device aliases load, and a name that ssh would read as an option is refused", (t) => {
  const file = configFile(t, {
    device: "Desk",
    otherDevices: ["desk", "laptop", "LAPTOP", "phone.tailnet.example"],
    passiveDevices: ["DESK", "phone.tailnet.example", "PHONE.tailnet.example"],
    publishLeads: true,
  });
  const shared = loadConfig();
  assert.equal(shared.device, "Desk");
  assert.deepEqual(shared.passiveDevices, ["phone.tailnet.example"]);
  assert.equal(shared.publishLeads, true);
  assert.deepEqual(
    shared.otherDevices,
    ["laptop", "phone.tailnet.example"],
    "a list shared by every device skips the device's own alias",
  );

  for (const [key, value] of [
    ["device", "-oProxyCommand=id"],
    ["otherDevices", ["laptop", "-oProxyCommand=id"]],
    ["otherDevices", ["laptop", "user@host"]],
    ["otherDevices", "laptop"],
    ["passiveDevices", ["-V"]],
    ["passiveDevices", "phone"],
    ["publishLeads", "true"],
  ] as const) {
    writeFileSync(file, JSON.stringify({ device: "desk", otherDevices: ["laptop"], [key]: value }));
    const reports: string[] = [];
    const config = loadConfig((message) => reports.push(message));
    assert.equal(reports.length, 1, JSON.stringify(value));
    assert.equal(reports[0]?.includes(`"${key}" must be`), true, reports[0]);
    assert.equal(config.device, undefined);
    assert.deepEqual(config.otherDevices, []);
  }
});

nodeTest("config status and presence labels sanitize protocol controls", (t) => {
  const file = configFile(t, {
    status: "\u0007thinking\twith\ncontrols\u009c",
  });
  assert.equal(loadConfig().status, "thinking with controls");
  writeFileSync(file, JSON.stringify({ status: "\u0000\u001b\u009c" }));
  assert.equal(loadConfig().status, undefined);

  const resolve = (sessionName: string | undefined, sessionId = "session-1234567890abcdef") =>
    resolveIntercomPresenceName(sessionName, sessionId);
  assert.equal(resolve("bad\nname\u0007"), "bad name");
  assert.equal(resolve("\u0007"), "subagent-chat-12345678");
});

nodeTest(
  "loadConfig silently falls back when the config path is absent or cannot be traversed",
  (t) => {
    const file = configFile(t, {});
    rmSync(file);
    const reports: string[] = [];
    const report = (message: string) => reports.push(message);
    assert.equal(loadConfig(report).brokerCommand, process.execPath);
    const directory = path.dirname(file);
    rmSync(directory, { recursive: true });
    writeFileSync(directory, "not a directory");
    assert.equal(loadConfig(report).brokerCommand, process.execPath);
    assert.deepEqual(reports, []);
  },
);

nodeTest("loadConfig reads the explicitly bound profile instead of ambient env", (t) => {
  configFile(t, { status: "ambient" });
  const profile = mkdtempSync(path.join(tmpdir(), "pi-intercom-profile-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  mkdirSync(path.join(profile, "intercom"), { recursive: true });
  writeFileSync(path.join(profile, "intercom", "config.json"), JSON.stringify({ status: "bound" }));
  assert.equal(loadConfig(() => undefined, profile).status, "bound");
  assert.equal(loadConfig().status, "ambient");
});

nodeTest("remote devices guard local selectors and name missing config keys", async () => {
  const valid = new RemoteDevices(
    { device: "desk", otherDevices: ["laptop"] },
    false,
    () => "/profile/intercom/config.json",
  );
  assert.deepEqual(await valid.list("DESK"), {
    refusal: "\"desk\" is this device. Omit 'device' to list its sessions.",
  });
  assert.deepEqual(valid.destination("worker @desk"), {
    kind: "local",
    name: "worker",
    suffix: "@desk",
  });
  assert.deepEqual(valid.destination("worker@laptop"), {
    kind: "remote",
    device: "laptop",
    name: "worker",
  });
  assert.equal(valid.destination("worker@unknown"), undefined);

  const missing = new RemoteDevices(
    { device: undefined, otherDevices: ["laptop"] },
    false,
    () => "/profile/intercom/config.json",
  );
  assert.throws(
    () => missing.address("worker@laptop"),
    /Set "device" \(this device's SSH alias\) in \/profile\/intercom\/config\.json\./u,
  );
  const noPeers = new RemoteDevices(
    { device: "desk", otherDevices: [] },
    false,
    () => "/profile/intercom/config.json",
  );
  assert.deepEqual(await noPeers.list("desk"), {
    refusal: "\"desk\" is this device. Omit 'device' to list its sessions.",
  });
  assert.deepEqual(await noPeers.list("all"), {
    refusal:
      'No devices are configured. Set "otherDevices" (the SSH aliases of your other devices) in /profile/intercom/config.json.',
  });
  const child = new RemoteDevices(
    { device: "desk", otherDevices: ["laptop"] },
    true,
    () => "/profile/intercom/config.json",
  );
  assert.deepEqual(await child.list("laptop"), {
    refusal: "Only a main session reaches other devices. Ask your main to do it.",
  });
  const unconfiguredChild = new RemoteDevices(
    { device: undefined, otherDevices: [] },
    true,
    () => "/profile/intercom/config.json",
  );
  assert.deepEqual(await unconfiguredChild.list("laptop"), {
    refusal: "Only a main session reaches other devices. Ask your main to do it.",
  });
});

function stubOfflineSsh(t: TestContext): string {
  const bin = mkdtempSync(path.join(tmpdir(), "pi-ic-ssh-"));
  const log = path.join(bin, "ssh.log");
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "ssh.cmd"), `@echo %* >> "${log}"\r\n@exit /b 255\r\n`);
  } else {
    writeFileSync(
      path.join(bin, "ssh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 255\n`,
      { mode: 0o755 },
    );
  }
  const previousPath = process.env["PATH"];
  process.env["PATH"] = `${bin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = previousPath;
    }
    rmSync(bin, { recursive: true, force: true });
  });
  return log;
}

function localSocket(t: TestContext): Socket {
  const socket = new Socket();
  t.mock.method(socket, "write", () => true);
  t.after(() => {
    socket.destroy();
  });
  return socket;
}

nodeTest(
  "DeviceLeads reuses settled config across 30 notices without repeated reads, parses, or malformed spam",
  async (t) => {
    stubOfflineSsh(t);
    const file = configFile(t, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
    // Let the real filesystem timestamp settle past coarse-clock ticks.
    await sleep(60);

    const readSpy = t.mock.method(fs, "readFileSync");
    const parseSpy = t.mock.method(JSON, "parse");
    const warnings = t.mock.method(console, "error", () => undefined);
    syncBuiltinESMExports();
    t.after(() => {
      readSpy.mock.restore();
      parseSpy.mock.restore();
      warnings.mock.restore();
      syncBuiltinESMExports();
    });

    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    const reader = {
      lead: { signals: { refs: ["a".repeat(64)], dependencies: [] }, devices: [], paths: [] },
    };

    assert.equal(readSpy.mock.callCount(), 1, "constructor reads config once");
    assert.equal(parseSpy.mock.callCount(), 1, "constructor parses config once");
    for (let i = 0; i < 30; i += 1) {
      discovery.changed();
      discovery.matches(reader);
    }
    assert.equal(readSpy.mock.callCount(), 1, "30 unchanged notices perform zero extra reads");
    assert.equal(parseSpy.mock.callCount(), 1, "30 unchanged notices perform zero extra parses");

    // Repeated malformed config must not spam warnings or re-parse unchanged bytes.
    writeFileSync(file, '{"broken":');
    for (let i = 0; i < 30; i += 1) {
      discovery.changed();
    }
    assert.equal(warnings.mock.callCount(), 1, "malformed config warns once, even before settle");
    assert.equal(parseSpy.mock.callCount(), 2, "unchanged malformed bytes are parsed once");

    // Wait for the malformed file to settle, then verify zero reads across 30 more notices.
    await sleep(60);
    discovery.changed();
    const settledReads = readSpy.mock.callCount();
    for (let i = 0; i < 30; i += 1) {
      discovery.changed();
    }
    assert.equal(readSpy.mock.callCount(), settledReads, "settled malformed config stops reading");
    assert.equal(warnings.mock.callCount(), 1, "settled malformed config never re-warns");

    // Different malformed content warns once for the new error.
    writeFileSync(file, '{"publishLeads":"yes"}');
    discovery.changed();
    discovery.changed();
    assert.equal(warnings.mock.callCount(), 2, "new malformed content warns once");
    assert.equal(
      String(warnings.mock.calls[1]?.arguments[0]).includes('"publishLeads" must be'),
      true,
    );

    // Missing config across 30 notices performs zero reads and zero warnings.
    rmSync(file);
    const beforeMissingReads = readSpy.mock.callCount();
    for (let i = 0; i < 30; i += 1) {
      discovery.changed();
    }
    assert.equal(readSpy.mock.callCount(), beforeMissingReads, "missing config never reads");
    assert.equal(warnings.mock.callCount(), 2, "missing config emits no warning");
  },
);

nodeTest(
  "DeviceLeads invalidates live routes on atomic rename, deletion, reappearance, path change, chmod, and same-tick writes",
  async (t) => {
    stubOfflineSsh(t);
    const file = configFile(t, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    const signals = { refs: ["b".repeat(64)], dependencies: [] };
    const reader = { lead: { signals, devices: ["mobile", "tablet"], paths: [] } };

    const attach = (origin: string, id: string): Socket => {
      const socket = localSocket(t);
      const header = { type: "publish-leads", version: 1, origin };
      discovery.receive(socket, {
        ...header,
        row: { id, cwd: ".", model: "pi", leadSignals: signals },
      });
      discovery.receive(socket, header);
      return socket;
    };

    // 1. Atomic rename replacing config revokes removed route immediately.
    const first = attach("mobile", "first");
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["first@mobile"],
    );
    const tmpFile = `${file}.tmp`;
    writeFileSync(
      tmpFile,
      JSON.stringify({ device: "far", otherDevices: ["tablet"], passiveDevices: ["tablet"] }),
    );
    renameSync(tmpFile, file);
    assert.deepEqual(discovery.matches(reader), [], "atomic rename revokes removed route");
    assert.equal(first.destroyed, true);

    // 2. Rename away / delete revokes route; reappearing restores it.
    const second = attach("tablet", "second");
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["second@tablet"],
    );
    const backup = `${file}.bak`;
    renameSync(file, backup);
    assert.deepEqual(discovery.matches(reader), [], "renaming config away clears routes");
    assert.equal(second.destroyed, true);
    renameSync(backup, file);
    const restored = attach("tablet", "restored");
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["restored@tablet"],
    );
    rmSync(file);
    assert.deepEqual(discovery.matches(reader), [], "deleting config clears routes");
    assert.equal(restored.destroyed, true);

    // 3. Reappearing file is loaded immediately.
    writeFileSync(
      file,
      JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] }),
    );
    const reappeared = attach("mobile", "reappeared");
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["reappeared@mobile"],
    );

    // 4. Changing PI_CODING_AGENT_DIR switches config path and drops previous routes.
    const otherProfile = mkdtempSync(path.join(tmpdir(), "pi-intercom-other-profile-"));
    t.after(() => rmSync(otherProfile, { recursive: true, force: true }));
    mkdirSync(path.join(otherProfile, "intercom"), { recursive: true });
    writeFileSync(
      path.join(otherProfile, "intercom", "config.json"),
      JSON.stringify({ device: "far", otherDevices: ["tablet"], passiveDevices: ["tablet"] }),
    );
    const previousDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = otherProfile;
    assert.deepEqual(discovery.matches(reader), [], "switching config path revokes old routes");
    assert.equal(reappeared.destroyed, true);
    const otherStream = attach("tablet", "other-profile");
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["other-profile@tablet"],
    );
    process.env["PI_CODING_AGENT_DIR"] = previousDir;
    assert.deepEqual(discovery.matches(reader), [], "switching back revokes other profile routes");
    assert.equal(otherStream.destroyed, true);

    // 5. Same-tick same-size in-place rewrite with identical mtimeNs/ctimeNs never serves stale routes.
    const configA = JSON.stringify({
      device: "far",
      otherDevices: ["mob1"],
      passiveDevices: ["mob1"],
    });
    const configB = JSON.stringify({
      device: "far",
      otherDevices: ["mob2"],
      passiveDevices: ["mob2"],
    });
    assert.equal(configA.length, configB.length);
    writeFileSync(file, configA);
    const realStat = fs.statSync;
    const realFstat = fs.fstatSync;
    const pinned = realStat(file, { bigint: true });
    const pinnedStamp = { mtimeNs: pinned.mtimeNs, ctimeNs: pinned.ctimeNs };
    const statMock = t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === file) {
        return Object.assign(realStat(file, { bigint: true }), pinnedStamp);
      }
      return Reflect.apply(realStat, fs, args);
    });
    const fstatMock = t.mock.method(fs, "fstatSync", (fd: number) =>
      Object.assign(realFstat(fd, { bigint: true }), pinnedStamp),
    );
    syncBuiltinESMExports();
    try {
      const sameTickReader = { lead: { signals, devices: ["mob1", "mob2"], paths: [] } };
      const mob1 = attach("mob1", "lead-1");
      assert.deepEqual(
        discovery.matches(sameTickReader).map((row) => row.id),
        ["lead-1@mob1"],
      );
      writeFileSync(file, configB);
      assert.deepEqual(
        discovery.matches(sameTickReader),
        [],
        "same-tick same-size write immediately invalidates stale route",
      );
      assert.equal(mob1.destroyed, true);
      attach("mob2", "lead-2");
      assert.deepEqual(
        discovery.matches(sameTickReader).map((row) => row.id),
        ["lead-2@mob2"],
      );
    } finally {
      statMock.mock.restore();
      fstatMock.mock.restore();
      syncBuiltinESMExports();
    }

    // 6. Unreadable file (chmod 000 on non-root POSIX) clears routes, logs once, and recovers.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const warnings = t.mock.method(console, "error", () => undefined);
      try {
        writeFileSync(
          file,
          JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] }),
        );
        const live = attach("mobile", "chmod-live");
        assert.deepEqual(
          discovery.matches(reader).map((row) => row.id),
          ["chmod-live@mobile"],
        );
        chmodSync(file, 0o000);
        assert.deepEqual(discovery.matches(reader), [], "unreadable config clears live routes");
        assert.equal(live.destroyed, true);
        for (let i = 0; i < 10; i += 1) {
          discovery.changed();
        }
        assert.equal(warnings.mock.callCount(), 1, "unreadable config warns once");
        chmodSync(file, 0o600);
        attach("mobile", "chmod-recovered");
        assert.deepEqual(
          discovery.matches(reader).map((row) => row.id),
          ["chmod-recovered@mobile"],
        );
      } finally {
        chmodSync(file, 0o600);
        warnings.mock.restore();
      }

      // 7. Unreadable parent directory (statSync EACCES) clears routes, warns once, and recovers.
      const dir = path.dirname(file);
      const dirWarnings = t.mock.method(console, "error", () => undefined);
      try {
        const liveDir = attach("mobile", "dir-eacces-live");
        assert.deepEqual(
          discovery.matches(reader).map((row) => row.id),
          ["dir-eacces-live@mobile"],
        );
        chmodSync(dir, 0o000);
        assert.deepEqual(discovery.matches(reader), [], "unreadable parent dir clears live routes");
        assert.equal(liveDir.destroyed, true);
        for (let i = 0; i < 10; i += 1) {
          discovery.changed();
        }
        assert.equal(dirWarnings.mock.callCount(), 1, "unreadable parent dir warns once");
        chmodSync(dir, 0o700);
        attach("mobile", "dir-eacces-recovered");
        assert.deepEqual(
          discovery.matches(reader).map((row) => row.id),
          ["dir-eacces-recovered@mobile"],
        );
      } finally {
        chmodSync(dir, 0o700);
        dirWarnings.mock.restore();
      }
    }

    // 8. Directory at config path clears routes, warns once, and recovers when replaced by a file.
    const dirPathWarnings = t.mock.method(console, "error", () => undefined);
    try {
      const liveBeforeDir = attach("mobile", "before-dir");
      assert.deepEqual(
        discovery.matches(reader).map((row) => row.id),
        ["before-dir@mobile"],
      );
      rmSync(file);
      mkdirSync(file);
      assert.deepEqual(discovery.matches(reader), [], "directory at config path clears routes");
      assert.equal(liveBeforeDir.destroyed, true);
      for (let i = 0; i < 10; i += 1) {
        discovery.changed();
      }
      assert.equal(dirPathWarnings.mock.callCount(), 1, "directory config path warns once");
      rmSync(file, { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] }),
      );
      attach("mobile", "after-dir");
      assert.deepEqual(
        discovery.matches(reader).map((row) => row.id),
        ["after-dir@mobile"],
      );
    } finally {
      dirPathWarnings.mock.restore();
    }

    // 9. Symlink retargeting and dangling symlink immediately invalidate stale routes.
    if (process.platform !== "win32") {
      const targetA = path.join(path.dirname(file), "target-a.json");
      const targetB = path.join(path.dirname(file), "target-b.json");
      writeFileSync(
        targetA,
        JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] }),
      );
      writeFileSync(
        targetB,
        JSON.stringify({ device: "far", otherDevices: ["tablet"], passiveDevices: ["tablet"] }),
      );
      rmSync(file, { force: true });
      symlinkSync(targetA, file);
      const symA = attach("mobile", "sym-a");
      assert.deepEqual(
        discovery.matches(reader).map((row) => row.id),
        ["sym-a@mobile"],
      );
      const nextLink = `${file}.link`;
      symlinkSync(targetB, nextLink);
      renameSync(nextLink, file);
      assert.deepEqual(discovery.matches(reader), [], "retargeted symlink revokes old route");
      assert.equal(symA.destroyed, true);
      const symB = attach("tablet", "sym-b");
      assert.deepEqual(
        discovery.matches(reader).map((row) => row.id),
        ["sym-b@tablet"],
      );
      rmSync(targetB);
      assert.deepEqual(discovery.matches(reader), [], "dangling symlink revokes live route");
      assert.equal(symB.destroyed, true);
      rmSync(file, { force: true });
      rmSync(targetA, { force: true });
    }
  },
);

nodeTest(
  "DeviceLeads re-verifies whole-second timestamps until the 2-second window settles",
  (t) => {
    stubOfflineSsh(t);
    const file = configFile(t, {
      device: "far",
      otherDevices: ["mob1"],
      passiveDevices: ["mob1"],
    });
    const wholeSecNs = BigInt(Math.floor(Date.now() / 1000)) * 1_000_000_000n;
    let hrNow = 1_000_000_000n;
    t.mock.method(process.hrtime, "bigint", () => hrNow);
    const realStat = fs.statSync;
    const realFstat = fs.fstatSync;
    const wholeStamp = { mtimeNs: wholeSecNs, ctimeNs: wholeSecNs };
    const statMock = t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === file) {
        return Object.assign(realStat(file, { bigint: true }), wholeStamp);
      }
      return Reflect.apply(realStat, fs, args);
    });
    const fstatMock = t.mock.method(fs, "fstatSync", (fd: number) =>
      Object.assign(realFstat(fd, { bigint: true }), wholeStamp),
    );
    const readSpy = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const discovery = new DeviceLeads(new Map());
      t.after(() => discovery.stop());
      assert.equal(readSpy.mock.callCount(), 1);
      // 100 ms is not enough for a whole-second filesystem; same-tick writes are still caught.
      hrNow += 100_000_000n;
      discovery.changed();
      assert.equal(readSpy.mock.callCount(), 2, "whole-second stamp still re-verifies at 100 ms");
      // Once 2 seconds elapse on the monotonic clock, one verification read settles the cache.
      hrNow += 2_000_000_000n;
      discovery.changed();
      const settledReads = readSpy.mock.callCount();
      for (let i = 0; i < 30; i += 1) {
        discovery.changed();
      }
      assert.equal(
        readSpy.mock.callCount(),
        settledReads,
        "settled whole-second config serves 30 notices with zero reads",
      );
    } finally {
      statMock.mock.restore();
      fstatMock.mock.restore();
      readSpy.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "DeviceLeads matches passiveDevices and incoming origins case-insensitively to canonical aliases",
  (t) => {
    stubOfflineSsh(t);
    const file = configFile(t, {
      device: "Far",
      otherDevices: ["Mobile"],
      passiveDevices: ["mobile"],
    });
    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    const signals = { refs: ["c".repeat(64)], dependencies: [] };
    const socket = localSocket(t);
    const header = { type: "publish-leads", version: 1, origin: "MOBILE" };
    discovery.receive(socket, {
      ...header,
      row: { id: "remote-1", name: "phone", cwd: ".", model: "pi", leadSignals: signals },
    });
    discovery.receive(socket, header);

    const reader = { lead: { signals, devices: ["mobile"], paths: [] } };
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["remote-1@Mobile"],
      "canonical otherDevices casing is used for published matches",
    );

    // Removing the mixed-case passive entry revokes the canonical live stream.
    writeFileSync(
      file,
      JSON.stringify({ device: "Far", otherDevices: ["Mobile"], passiveDevices: [] }),
    );
    assert.deepEqual(discovery.matches(reader), []);
    assert.equal(socket.destroyed, true);
  },
);
