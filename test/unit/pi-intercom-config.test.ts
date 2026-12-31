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
import path from "node:path";
import { tmpdir } from "node:os";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { createIntercomConfigReader, loadConfig } from "../../src/pi-intercom/config.ts";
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

nodeTest("30 unchanged device lead notices read and parse settled config once", (t) => {
  const file = configFile(t, { device: "far", otherDevices: ["mobile"] });
  fs.utimesSync(file, 0, 0);
  const { ctimeMs } = fs.statSync(file, { bigint: true });
  t.mock.timers.enable({ apis: ["Date"], now: Number(ctimeMs) + 1_000 });
  const read = t.mock.method(fs, "readFileSync");
  const parse = t.mock.method(JSON, "parse");
  const warnings = t.mock.method(console, "error", () => undefined);
  syncBuiltinESMExports();
  const leads = new DeviceLeads(new Map());
  try {
    for (let index = 0; index < 30; index++) {
      leads.changed();
    }
    assert.deepEqual([read.mock.callCount(), parse.mock.callCount()], [1, 1]);

    for (const malformed of ['{"device":', '{"publishLeads":"yes"}']) {
      writeFileSync(file, malformed);
      for (let index = 0; index < 30; index++) {
        leads.changed();
      }
    }
    assert.equal(parse.mock.callCount(), 3, "parse only the two new config revisions");
    assert.equal(warnings.mock.callCount(), 2, "report each changed malformed config once");
    assert.match(String(warnings.mock.calls[1]?.arguments[0]), /"publishLeads" must be/u);

    rmSync(file);
    const reads = read.mock.callCount();
    leads.changed();
    leads.changed();
    assert.equal(read.mock.callCount(), reads, "an absent file needs no read");
    assert.equal(warnings.mock.callCount(), 2, "missing config is silent");
  } finally {
    leads.stop();
    read.mock.restore();
    parse.mock.restore();
    syncBuiltinESMExports();
  }
});

nodeTest("fresh config is reread before settling and on the first settled notice", (t) => {
  const file = configFile(t, { device: "one" });
  const { ctimeMs } = fs.statSync(file, { bigint: true });
  t.mock.timers.enable({ apis: ["Date"], now: Number(ctimeMs) });
  const bytes = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  const read = createIntercomConfigReader();
  try {
    assert.equal(read().device, "one");
    t.mock.timers.tick(999);
    assert.equal(read().device, "one");
    assert.equal(bytes.mock.callCount(), 2);
    t.mock.timers.tick(1);
    assert.equal(read().device, "one");
    assert.equal(bytes.mock.callCount(), 3, "verify the bytes before trusting the old stamp");
    assert.equal(read().device, "one");
    assert.equal(bytes.mock.callCount(), 3, "reuse the verified settled generation");
  } finally {
    bytes.mock.restore();
    syncBuiltinESMExports();
  }
});

nodeTest(
  "cached config follows rapid rewrites, replacement, missing files, and profile changes",
  (t) => {
    const file = configFile(t, { device: "one" });
    const read = createIntercomConfigReader();
    const { ctimeMs } = fs.statSync(file, { bigint: true });
    t.mock.timers.enable({ apis: ["Date"], now: Number(ctimeMs) });
    assert.equal(read().device, "one");
    for (const device of ["two", "one", "two"]) {
      writeFileSync(file, JSON.stringify({ device }));
      assert.equal(read().device, device, "observe each same-size rewrite without yielding");
    }

    const replacement = `${file}.new`;
    writeFileSync(replacement, '{"device":"new"}');
    renameSync(replacement, file);
    assert.equal(read().device, "new");
    renameSync(file, replacement);
    assert.equal(read().device, undefined);
    renameSync(replacement, file);
    assert.equal(read().device, "new");
    rmSync(file);
    assert.equal(read().device, undefined);
    writeFileSync(file, '{"device":"one"}');
    assert.equal(read().device, "one");

    const profile = path.join(path.dirname(file), "other-profile");
    mkdirSync(path.join(profile, "intercom"), { recursive: true });
    writeFileSync(path.join(profile, "intercom", "config.json"), '{"device":"two"}');
    process.env["PI_CODING_AGENT_DIR"] = profile;
    assert.equal(read().device, "two", "switch to the newly bound profile immediately");
  },
);

nodeTest(
  "cached config tracks symlink targets and discards a superseded read",
  { skip: process.platform === "win32" },
  (t) => {
    const file = configFile(t, { device: "old" });
    const target = `${file}.target`;
    renameSync(file, target);
    symlinkSync(target, file);
    const replacement = `${file}.new`;
    writeFileSync(replacement, '{"device":"new"}');
    const nativeRead = fs.readFileSync;
    const readSpy = t.mock.method(fs, "readFileSync");
    readSpy.mock.mockImplementationOnce(
      new Proxy(nativeRead, {
        apply(read, _receiver, args: Parameters<typeof fs.readFileSync>) {
          const raw = read(...args);
          renameSync(replacement, file);
          return raw;
        },
      }),
    );
    syncBuiltinESMExports();
    const read = createIntercomConfigReader();
    try {
      assert.equal(read().device, undefined, "discard bytes from the superseded descriptor");
      assert.equal(read().device, "new");
    } finally {
      readSpy.mock.restore();
      syncBuiltinESMExports();
    }
    rmSync(file);
    symlinkSync(target, file);
    assert.equal(read().device, "old");
    rmSync(target);
    assert.equal(read().device, undefined, "a dangling symlink revokes the old config");
  },
);

nodeTest(
  "cached config clears unreadable paths, deduplicates warnings, and recovers",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  (t) => {
    const file = configFile(t, { device: "far" });
    const read = createIntercomConfigReader();
    const warnings = t.mock.method(console, "error", () => undefined);
    for (const [index, inaccessible] of [file, path.dirname(file)].entries()) {
      assert.equal(read().device, "far");
      const mode = fs.statSync(inaccessible).mode;
      chmodSync(inaccessible, 0);
      try {
        assert.equal(read().device, undefined);
        assert.equal(read().device, undefined);
        assert.equal(warnings.mock.callCount(), index + 1);
      } finally {
        chmodSync(inaccessible, mode);
      }
    }
    assert.equal(read().device, "far");
    rmSync(file);
    mkdirSync(file);
    assert.equal(read().device, undefined);
    assert.equal(read().device, undefined);
    assert.equal(warnings.mock.callCount(), 3);
    rmSync(file, { recursive: true });
    writeFileSync(file, '{"device":"far"}');
    assert.equal(read().device, "far");
  },
);
