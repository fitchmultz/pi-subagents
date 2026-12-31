import "../support/isolated-home.ts";
import { test as nodeTest, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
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
