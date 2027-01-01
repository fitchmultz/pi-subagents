import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import {
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen, stripTerminalSequences } from "@earendil-works/pi-tui";
import { listDeviceLeads, RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { renderCompactResult, renderIntercomCall } from "../../src/shared/compact-cards.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import {
  assertDefined,
  readJson,
  record,
  records,
  text,
  numberValue,
} from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createNativeIntercomReplay,
  at,
  executeIntercom,
  failureOf,
  registeredTool,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import { connectPeer } from "../support/native-intercom-replay-tools.ts";

const fixture = await createNativeIntercomReplay();
const { root, agentDir, fauxAssistantMessage, fauxToolCall, launchBroker, makeSession } = fixture;
const { standInDevices, farDevice } = createReplayDevices(fixture);

nodeTest(
  "cancelling device discovery keeps completed rows and identifies unfinished devices",
  async (t) => {
    const devices = standInDevices(t);
    const main = await makeSession(t, "list-cancel-owner", {
      config: { device: "home", otherDevices: ["peer", "stalled"] },
    });
    await connectPeer(t, root, { name: "list-cancel-worker" });
    const tool = registeredTool(main.session, "intercom");
    const controller = new AbortController();
    const preview = Promise.withResolvers<undefined>();
    const params = { action: "list", device: "all", to: "list-cancel" };
    const call = tool.execute(randomUUID(), params, controller.signal, (update) => {
      if (record(update.details)["pendingDevices"] !== undefined) {
        preview.resolve(undefined);
      }
    });
    try {
      await preview.promise;
      assert.equal(devices.calls().length, 2);
    } finally {
      controller.abort();
    }
    const result = await call;
    const resultText = result.content[0]?.text ?? "";
    assert.equal(result.isError, true, resultText);
    const details = record(result.details);
    assert.equal(details["reasonCode"], "cancelled");
    assert.deepEqual(details["cancelledDevices"], ["stalled"]);
    assert.ok(numberValue(details["sessionCount"]) > 0);

    initTheme("dark", false);
    const card = new ToolExecutionComponent(
      "intercom",
      "cancelled-devices",
      params,
      {},
      { renderCall: renderIntercomCall, renderResult: renderCompactResult },
      new TuiMainScreen(new ProcessTerminal()),
      root,
    );
    card.updateResult(
      { content: [{ type: "text", text: resultText }], details: result.details, isError: true },
      false,
    );
    const cardText = () => card.render(68).map(stripTerminalSequences).join("\n");
    assert.match(cardText(), /cancelled[^\n]*stalled/u);
    card.setExpanded(true);
    const expanded = cardText();
    assert.match(expanded, /list-cancel-owner@peer/u);
    assert.match(expanded, /list-cancel-worker@peer/u);

    const single = new AbortController();
    const reading = tool.execute(
      randomUUID(),
      { action: "list", device: "stalled" },
      single.signal,
    );
    try {
      await waitFor(() => devices.calls().length === 3, "single-device SSH is in flight");
    } finally {
      single.abort();
    }
    assert.deepEqual(record((await reading).details)["cancelledDevices"], ["stalled"]);
  },
);

nodeTest(
  "native device list runs one ssh per configured device for a main and prints each outcome",
  async (t) => {
    const devices = standInDevices(t);
    const config = {
      device: "home",
      otherDevices: ["peer", "quiet", "down", "old", "broken"],
      passiveDevices: ["peer"],
    };
    const main = await makeSession(t, "device-main", { config });
    const rootSessionId = main.session.sessionManager.getSessionId();
    const child = await makeSession(t, "device-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    const unset = await makeSession(t, "device-unset");
    const bridge = new IntercomClient();
    t.after(() => bridge.disconnect());
    await bridge.connect(
      { name: "bridge-bot", cwd: root, model: "remote-bridge" },
      "remote-fixture-bridge",
    );
    for (const nativeSender of [undefined, true] as const) {
      const transient = new IntercomClient();
      t.after(() => transient.disconnect());
      const name = nativeSender === true ? "native-relay" : "one-way-forward";
      await transient.connect(
        { name: `${name}@peer`, cwd: root, model: "remote-cli", nativeSender },
        `test-${name}`,
      );
    }
    const list = async (
      caller: { readonly session: AgentSession },
      params: Readonly<Record<string, unknown>>,
    ) => (await executeIntercom(caller, { action: "list", ...params })).content[0]?.text ?? "";

    // Without `device` the list is the local one, and nothing is run.
    const localList = await list(main, {});
    assert.match(localList, /\*\*Other main sessions \(\d+\):\*\*\n/);
    assert.match(localList, /• device-main \([^\n]+\[self, idle\]/);
    assert.doesNotMatch(localList, /worker_started:/);
    const refused = async (caller: { readonly session: AgentSession }, device: string) =>
      (await failureOf(executeIntercom(caller, { action: "list", device }))).message;
    assert.match(await refused(child, "all"), /Only a main session reaches other devices/);
    const message = await refused(unset, "all");
    assert.ok(message.startsWith("No devices are configured."), message);
    assert.ok(message.includes(path.join(agentDir, "intercom", "config.json")), message);
    assert.ok(message.includes('"device"') && message.includes('"otherDevices"'), message);
    assert.match(await refused(main, "home"), /"home" is this device/);
    assert.match(
      await refused(main, "elsewhere"),
      /Unknown device "elsewhere". Use "all" or one of: peer, quiet, down, old, broken\./,
    );
    assert.deepEqual(devices.calls(), []);

    const blocks = (await list(main, { device: "all" })).split("\n\n");
    assert.equal(blocks.length, 6, "five devices and the closing line");
    const [peer = "", quiet, down, old, broken, footer] = blocks;
    // The bridge mailbox is addressable; transient command peers and children are not listed.
    const rows = peer.split("\n").filter((line) => line.startsWith("• "));
    assert.equal(peer.split("\n")[0], `**Main sessions on peer (${rows.length}):**`);
    const mainRow = rows.find((row) => row.startsWith("• device-main@peer ("));
    assertDefined(mainRow);
    assert.ok(peer.includes(`▸ ${path.join(root, "device-main")}`));
    assert.match(mainRow, /^• device-main@peer \(pi-[0-9a-f]{5,}@peer\) \(\S+\) \[idle\]$/);
    assert.ok(rows.some((row) => row.startsWith("• device-unset@peer (")));
    assert.ok(rows.some((row) => row.startsWith("• fixture-host@peer (")));
    assert.doesNotMatch(peer, /worker_started:/);
    assert.match(
      rows.find((row) => row.startsWith("• bridge-bot@peer (")) ?? "",
      /no last reader/u,
    );
    assert.doesNotMatch(peer, /device-child|intercom-list|\(remote-cli\)/);
    assert.equal(quiet, "**Main sessions on quiet (0):** no Pi session is connected there.");
    const listedAt = Date.now();
    const reply = (device: string) =>
      record(readJson(path.join(devices.fixture, `reply-${device}.json`)));
    // No broker runs for `quiet`: the command answers with an empty list and starts none.
    const { now, ...quietReply } = reply("quiet");
    assert.deepEqual(quietReply, { version: 1, sessions: [], idle: true });
    assert.ok(numberValue(now) <= listedAt && numberValue(now) > listedAt - 60_000);
    assert.equal(existsSync(devices.quietRuntime), false, "the command starts no broker");
    assert.ok(!devices.boots().includes(devices.quietRuntime), "an idle device must not boot Node");
    const sessions = records(reply("peer")["sessions"]);
    assert.ok(
      sessions.some(({ model, name }) => model === "remote-bridge" && name === "bridge-bot"),
    );
    assert.deepEqual(
      sessions.filter(({ model }) => model === "remote-cli"),
      [],
    );
    // Only the fields of a row leave the device (including rootSessionId for cross-device fleet
    // correlation; no incarnation or guard, and optional live counts omitted when unset).
    const sent = sessions.find((session) => session["name"] === "device-main");
    assertDefined(sent);
    assert.ok(numberValue(sent["startedAt"]) <= listedAt && numberValue(sent["startedAt"]) > 0);
    assert.equal(sent["lastReader"], true);
    assert.equal(sent["rootSessionId"], rootSessionId);
    assert.deepEqual(Object.keys(sent).toSorted(), [
      "cwd",
      "id",
      "lastIntercomActivity",
      "lastReader",
      "lastSeen",
      "model",
      "name",
      "projectId",
      "rootSessionId",
      "startedAt",
      "status",
    ]);
    assert.equal(down, "**down:** unreachable (connect to host down port 22: Operation timed out)");
    assert.equal(
      old,
      "**old:** not listed: its pi-subagents has no cross-device command; update pi-subagents there",
    );
    // An error that the command reports is shown. It is not read as "no sessions".
    assert.equal(
      broken,
      "**broken:** not listed: PI_INTERCOM_RUNTIME_DIR must be an absolute short Unix socket directory.",
    );
    assert.equal(
      footer,
      "**Other devices:** send and last use the targets above, which end in @device.",
    );
    const installed = (store: string) =>
      `~/.pi/agent/${store}/pi-subagents/dist/pi-intercom/remote-cli.js`;
    const fromGit = installed("git/github.com/fitchmultz");
    const fromNpm = installed("npm/node_modules/@fitchmultz");
    assert.deepEqual(
      devices
        .calls()
        .map((line) => {
          assert.ok(line.includes(fromGit) && line.includes(fromNpm));
          return line.split(" exec sh -c ")[0];
        })
        .sort((a, b) => String(a).localeCompare(String(b))),
      ["broken", "down", "old", "peer", "quiet"].map(
        (device) => `-o BatchMode=yes -o ConnectTimeout=10 ${device}`,
      ),
    );
    assert.deepEqual(
      devices.requests("peer").map((line) => record(JSON.parse(line))),
      [{ version: 1, command: "list", origin: "home", recovery: 1 }],
    );

    const one = await list(main, { device: "peer", to: "FIXTURE-HOST" });
    assert.match(
      one,
      new RegExp(
        `^\\*\\*Main sessions on peer matching "FIXTURE-HOST" \\(1 of ${rows.length}\\):\\*\\*\\n• fixture-host@peer \\([^\\n]+\\n\\n\\*\\*Other devices:`,
      ),
    );
    assert.equal(devices.calls().length, 6, "one alias runs one ssh");
    const output = t.mock.method(console, "log", () => undefined);
    await main.session.prompt("/peers");
    const roster = String(output.mock.calls[0]?.arguments[0]);
    assert.match(roster, /home · online/u);
    assert.match(roster, /peer · online[^]*bridge-bot/u);
    assert.match(roster, /quiet · idle · no broker/u);
    assert.match(roster, /down · unavailable · unreachable/u);
    assert.equal(devices.calls().length, 11, "the command queries each configured alias once");
    assert.equal(main.faux.state.callCount, 0);
    assert.equal(child.session.extensionRunner.getCommand("peers"), undefined);
    assert.deepEqual([main.errors, child.errors, unset.errors], [[], [], []]);
  },
);

nodeTest("lead lookups skip Node only when the shell can verify a cold broker", async (t) => {
  const devices = standInDevices(t);
  const lookup = () => listDeviceLeads("quiet", "home", AbortSignal.timeout(5000));
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(devices.boots(), []);
  mkdirSync(devices.quietRuntime, { recursive: true });
  const owner = path.join(devices.quietRuntime, "broker.pid");
  writeFileSync(owner, "incomplete PID record");
  assert.equal(await lookup(), undefined);
  rmSync(owner);
  const socket = path.join(devices.quietRuntime, "broker.sock");
  const server = net.createServer().listen(`${socket}.tmp`);
  await once(server, "listening");
  renameSync(`${socket}.tmp`, socket);
  await server[Symbol.asyncDispose]();
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(
    devices.boots(),
    [devices.quietRuntime, devices.quietRuntime],
    "an uncertain owner and a stale socket both go through remote-cli",
  );
  rmSync(devices.quietRuntime, { recursive: true });
});

nodeTest(
  "the SSH precheck works across login shells with TMPDIR and Termux PREFIX sockets",
  async (t) => {
    const devices = standInDevices(t);
    await listDeviceLeads("quiet", "home");
    const [call] = devices.calls();
    assertDefined(call);
    const temp = mkdtempSync(path.join(process.platform === "android" ? tmpdir() : "/tmp", "ic-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    assertDefined(process.getuid);
    const dir = path.join(temp, `pi-intercom-${process.getuid()}`);
    mkdirSync(dir, { recursive: true });
    // Redirect the literal Unix fallback too. Neither this shell nor the
    // stand-in Node executable can access the workstation broker.
    const bin = path.join(devices.fixture, "bin");
    writeFileSync(path.join(bin, "node"), "#!/bin/sh\nprintf 'found\\n'\n");
    const command = text(call.split(" quiet ")[1]).replace('"/tmp/', `"${temp}/empty/`);
    assert.ok(command.includes(`"${temp}/empty/`));
    const prefix = path.join(temp, "other");
    const probe = (shell: string, extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(shell, ["-c", command], {
        env: {
          HOME: path.join(devices.fixture, "home"),
          PATH: process.env["PATH"],
          TMPDIR: temp,
          PREFIX: prefix,
          ...extra,
        },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const shells = ["sh", ...["/bin/zsh", "/bin/tcsh"].filter((shell) => existsSync(shell))];
    for (const shell of shells) {
      assert.match(probe(shell), /"sessions":\[\]/u);
      assert.equal(probe(shell, { PI_INTERCOM_RUNTIME_DIR: "relative" }), "found");
    }
    for (const metadata of ["broker.spawn.lock", "broker.pid", "broker.transition"]) {
      writeFileSync(path.join(dir, metadata), "");
      for (const shell of shells) {
        assert.equal(probe(shell), "found", metadata);
      }
      rmSync(path.join(dir, metadata));
    }
    await using server = net.createServer().listen(path.join(dir, "broker.sock"));
    await once(server, "listening");
    for (const shell of shells) {
      assert.equal(probe(shell), "found");
    }
    const termux = path.join(prefix, "tmp", path.basename(dir));
    mkdirSync(termux, { recursive: true });
    await using android = net.createServer().listen(path.join(termux, "broker.sock"));
    await once(android, "listening");
    for (const shell of shells) {
      assert.equal(probe(shell, { TMPDIR: path.join(temp, "empty") }), "found");
    }
  },
);

nodeTest("device list bounds a stalled SSH process even without a caller deadline", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices({ device: "home", otherDevices: ["deadline"] }, false);
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const pending = remote.list("deadline");
  await waitFor(() => devices.calls().length === 1, "stalled SSH started");
  controller.abort();
  assert.ok(
    timeout.mock.calls.some(
      ({ arguments: [ms] }) => ms !== undefined && ms > 10_000 && ms <= 30_000,
    ),
  );
  const result = await pending;
  assert.ok("listings" in result && result.listings.some((row) => "failure" in row));
});

nodeTest(
  "project-scoped SSH discovery uses the registered origin instead of the remote path",
  async (t) => {
    standInDevices(t);
    const cfg = { device: "home", otherDevices: ["peer"] };
    const cwd = path.join(root, "mesh-project");
    const git = (args: readonly string[]) => {
      const result = spawnSync("git", args, { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    git(["init", "-q", "-b", "main", cwd]);
    git(["-C", cwd, "remote", "add", "origin", "git@example.com:team/mesh.git"]);
    const owner = await makeSession(t, "mesh-project-owner", { config: cfg, cwd });
    const current = await registeredSession(
      owner.sender,
      owner.session.sessionManager.getSessionId(),
    );
    const repoKey = hash("sha256", "example.com/team/mesh", "hex");
    assert.equal(current.repoKey, repoKey);
    const clone = new IntercomClient();
    const unrelated = new IntercomClient();
    for (const client of [clone, unrelated]) {
      t.after(() => client.disconnect());
    }
    await clone.connect({ name: "mesh-clone", model: "fixture", cwd: "/another/machine" });
    clone.updatePresence({ repoKey });
    await clone.listSessions();
    await unrelated.connect({
      name: "different-origin",
      cwd,
      model: "fixture",
      projectId: current.projectId,
      gitRepo: current.gitRepo,
    });
    const list = async () =>
      await executeIntercom(owner, { action: "list", device: "peer", scope: "project" });
    const matched = await list();
    assert.match(text(matched.content[0]?.text), /mesh-clone@peer/u);
    assert.doesNotMatch(text(matched.content[0]?.text), /different-origin/u);
    clone.updatePresence({ repoKey: null });
    await clone.listSessions();
    assert.doesNotMatch(text((await list()).content[0]?.text), /mesh-clone/u);
  },
);

nodeTest("an all-device list gives only the stalled host the configured deadline", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices(
    { device: "home", otherDevices: ["deadline", "quiet"], listTimeoutMs: 500 },
    false,
  );
  const result = await remote.list("all");
  assert.ok("listings" in result);
  assert.deepEqual(result.listings[0], {
    device: "deadline",
    failure: "not listed: timed out after 500 ms",
  });
  assert.deepEqual(at(result.listings[1], "sessions"), []);
  assert.equal(devices.calls().length, 2);
});

nodeTest(
  "native project leads share device discovery without waiting for a stalled host",
  async (t) => {
    const devices = standInDevices(t);
    let api: ExtensionAPI | undefined;
    const far = await farDevice(t, devices, "waiting-remote", {
      configure(pi) {
        api = pi;
      },
    });
    assertDefined(api);
    api.events.emit("pi-subagents:children-active", true);
    far.faux.setResponses([fauxAssistantMessage("Waiting for my child.")]);
    await far.session.prompt("Private request: fix task MOB-421. Edit README.md.");
    await executeIntercom(far, { action: "list" });
    const config = { device: "home", otherDevices: ["stalled", "far"] };
    const configPath = path.join(agentDir, "intercom/config.json");
    writeFileSync(configPath, JSON.stringify(config));
    const original = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const local = path.join(original, "local");
    let log = "";
    const home = launchBroker(local, (chunk) => {
      log += text(chunk);
    });
    const shutdown = async () => {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = original;
      try {
        if (home.exitCode === null) {
          const exited = once(home, "exit");
          home.kill("SIGTERM");
          await exited;
        }
      } finally {
        rmSync(configPath, { force: true });
      }
    };
    const sessions = async () => {
      try {
        await waitFor(() => log.includes("Intercom broker started"), "configured local broker");
        process.env["PI_INTERCOM_RUNTIME_DIR"] = local;
        const here = await makeSession(t, "device-lead");
        const other = await makeSession(t, "different-device-lead");
        return { here, other };
      } finally {
        t.after(shutdown);
      }
    };
    const { here, other } = await sessions();
    const requests: string[] = [];
    here.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        await waitFor(() => devices.requests("far").length > 0, "automatic discovery started");
        // Observe an actual published roster before allowing the next tool turn.
        const witness = new IntercomClient();
        await witness.connect({
          name: "witness",
          cwd: root,
          model: "fixture",
          incarnation: randomUUID(),
        });
        try {
          witness.updatePresence({
            leadPaths: [],
            leadDevices: ["far"],
            leadSignals: { refs: [hash("sha256", "MOB-421", "hex")], dependencies: [] },
          });
          await waitFor(
            async () =>
              (await witness.projectLeads(true))?.some((row) => row.name === "waiting-remote") ===
              true,
            "one device published while the other is stalled",
          );
        } finally {
          await witness.disconnect();
        }
        return fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return fauxAssistantMessage("Seen.");
      },
    ]);
    await here.session.prompt("Continue MOB-421.");
    let unrelated = "";
    other.faux.setResponses([
      ({ messages }) => {
        unrelated = JSON.stringify(messages);
        return fauxAssistantMessage("Unrelated.");
      },
    ]);
    await other.session.prompt("Continue MOB-422.");
    assert.equal(requests.length, 2);
    assert.match(requests[1] ?? "", /waiting-remote/);
    assert.match(requests[1] ?? "", /@far/);
    assert.doesNotMatch(unrelated, /waiting-remote/);
    assert.equal(far.faux.state.callCount, 1);
    assert.deepEqual(
      devices
        .calls()
        .map((line) => (line.includes(" stalled ") ? "stalled" : "far"))
        .sort(),
      ["far", "stalled"],
    );
    const reply = readFileSync(path.join(devices.fixture, "reply-far.json"), "utf8");
    assert.match(reply, /waiting-remote/);
    assert.doesNotMatch(reply, /Private request|README\.md|MOB-421|leadPaths/);
  },
);

nodeTest(
  "live pi-subagents active count updates propagate through presence and remote-cli without emitting null",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    let peerApi: ExtensionAPI | undefined;
    const reader = await makeSession(t, "fleet-count-reader", { config });
    const peer = await makeSession(t, "fleet-count-peer", {
      config,
      configure(pi) {
        peerApi = pi;
      },
    });
    assertDefined(peerApi);
    const peerRootSessionId = peer.session.sessionManager.getSessionId();
    const readRemotePeer = async () => {
      await executeIntercom(reader, { action: "list", device: "peer", to: "fleet-count-peer" });
      const row = records(
        record(readJson(path.join(devices.fixture, "reply-peer.json")))["sessions"],
      ).find((session) => session["name"] === "fleet-count-peer");
      assertDefined(row);
      return row;
    };

    const initial = await readRemotePeer();
    assert.equal(initial["rootSessionId"], peerRootSessionId);
    assert.equal(Object.hasOwn(initial, "activeSubagents"), false);

    for (const activeCount of [1, 2, 0]) {
      peerApi.events.emit("pi-subagents:children-count", { activeCount });
      const expected = activeCount === 0 ? undefined : activeCount;
      await waitFor(async () => {
        const row = (await peer.sender.listSessions()).find(
          ({ name }) => name === "fleet-count-peer",
        );
        return row !== undefined && row.activeSubagents === expected;
      }, `broker sees active count ${activeCount}`);
      const row = await readRemotePeer();
      assert.equal(row["rootSessionId"], peerRootSessionId);
      if (activeCount === 0) {
        assert.equal(Object.hasOwn(row, "activeSubagents"), false);
      } else {
        assert.equal(row["activeSubagents"], activeCount);
      }
    }
    assert.deepEqual([...reader.errors, ...peer.errors], []);
  },
);
