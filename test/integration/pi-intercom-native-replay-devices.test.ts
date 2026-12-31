import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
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
import { text as readStream } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { test as nodeTest } from "node:test";
import type { ExtensionAPI, AgentSession } from "@earendil-works/pi-coding-agent";
import { listDeviceLeads, RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { LAST_MESSAGE_PAGE_LIMIT } from "../../src/pi-intercom/types.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import {
  assertDefined,
  readJson,
  record,
  records,
  text,
  numberValue,
} from "../support/assertions.ts";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import {
  executeExternalIntercomTool,
  type ExternalToolPeer,
} from "../../src/pi-intercom/harness/peer-tools.ts";
import type { IntercomToolParams } from "../../src/pi-intercom/runtime-types.ts";
import {
  createNativeIntercomReplay,
  repo,
  at,
  executeIntercom,
  failureOf,
  inboundId,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const {
  root,
  agentDir,
  fauxAssistantMessage,
  fauxToolCall,
  fixtureClient,
  launchBroker,
  makeSession,
} = fixture;
const { standInDevices, farDevice } = createReplayDevices(fixture);

for (const scenario of ["last", "last-missing", "batch", "send"]) {
  const action = scenario === "last-missing" ? "last" : scenario;
  const found = scenario === "last" || scenario === "batch";
  nodeTest(`remote CLI ${scenario} does not retarget after lookup`, async (t) => {
    const lookup = `race-${scenario}`;
    const originalId = `original-${lookup}`;
    const original = new IntercomClient();
    const replacement = new IntercomClient();
    for (const client of [original, replacement]) {
      t.after(() => client.disconnect());
    }
    if (found) {
      await original.connect({ name: lookup, cwd: root, model: "fixture" }, originalId);
    }
    const name = found ? originalId : lookup;
    const replacementId = `replacement-${lookup}`;
    const reads: string[] = [];
    const received: unknown[] = [];
    replacement.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
      reads.push(requestId);
      replacement.respondLast(requestId, {
        session: { id: replacementId, name, cwd: root, model: "fixture" },
        entryId: "other-history",
        text: "Replacement history",
        offset: 0,
        totalLength: "Replacement history".length,
      });
    });
    replacement.on("message", (_from, message: unknown) => received.push(message));

    // Pause the real CLI after its real list response, before it issues the read or send.
    const preload = path.join(root, `${lookup}.mjs`);
    const clientUrl = pathToFileURL(path.join(repo, "src/pi-intercom/broker/client.ts")).href;
    writeFileSync(
      preload,
      `
      import { IntercomClient } from ${JSON.stringify(clientUrl)};
      const list = IntercomClient.prototype.listSessions;
      IntercomClient.prototype.listSessions = async function (target) {
        const rows = await list.call(this, target);
        if (target === ${JSON.stringify(lookup)}) {
          await new Promise((release) => {
            process.once("message", release);
            process.send(rows.some((row) => row.name === target));
          });
          process.disconnect();
        }
        return rows;
      };
    `,
    );
    const child = fork(path.join(repo, "src/pi-intercom/remote-cli.ts"), {
      execArgv: ["--import", preload],
      stdio: ["pipe", "pipe", "inherit", "ipc"],
    });
    const closed = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await closed;
      }
    });
    assertDefined(child.stdin);
    assertDefined(child.stdout);
    const replyText = readStream(child.stdout);
    const id = randomUUID();
    const read = { command: "last", to: lookup, device: "peer", query: {} };
    const item =
      action === "send"
        ? {
            command: "send",
            to: lookup,
            device: "peer",
            from: { id: "source", name: "Source", cwd: root },
            message: { text: "Do not send to a late registrant.", messageId: id },
          }
        : read;
    const request = action === "batch" ? { command: "batch", requests: [item] } : item;
    const listed = once(child, "message", { signal: AbortSignal.timeout(5000) });
    child.stdin.end(JSON.stringify({ version: 1, origin: "home", ...request }));
    const notices: readonly unknown[] = await listed;
    assert.equal(notices[0], found);
    if (found) {
      await original.disconnect();
    }
    await replacement.connect({ name, cwd: root, model: "fixture" }, replacementId);
    await waitFor(
      async () => !(await replacement.listSessions()).some((row) => row.id === originalId),
      "only the replacement registered before dispatch",
    );
    child.send("continue");
    await closed;
    const reply: unknown = JSON.parse(await replyText);
    await replacement.listSessions();
    assert.deepEqual(reads, []);
    assert.deepEqual(received, []);
    if (action === "send") {
      assert.deepEqual(at(reply, "receipt"), {
        id,
        accepted: false,
        delivered: false,
        reason: "Session not found",
      });
    } else {
      assert.equal(
        at(action === "batch" ? records(at(reply, "results"))[0] : reply, "error"),
        "Session not found",
      );
    }
  });
}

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
    const present = await main.sender.listSessions();
    assert.deepEqual(
      present
        .filter(({ model }) => model === "remote-cli")
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .map(({ nativeSender }) => nativeSender),
      [true, undefined],
    );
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
    assert.deepEqual(quietReply, { version: 1, sessions: [] });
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
    assert.deepEqual(devices.requests("peer"), ['{"version":1,"command":"list","origin":"home"}']);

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
    assert.match(roster, /quiet · online · 0 peers/u);
    assert.match(roster, /down · unavailable · unreachable/u);
    assert.equal(devices.calls().length, 11, "the command queries each configured alias once");
    assert.equal(main.faux.state.callCount, 0);
    assert.equal(child.session.extensionRunner.getCommand("peers"), undefined);
    assert.deepEqual([main.errors, child.errors, unset.errors], [[], [], []]);
  },
);

nodeTest("lead lookups skip Node only for missing broker sockets", async (t) => {
  const devices = standInDevices(t);
  const lookup = () => listDeviceLeads("quiet", "home", AbortSignal.timeout(5000));
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(devices.boots(), []);
  mkdirSync(devices.quietRuntime);
  const socket = path.join(devices.quietRuntime, "broker.sock");
  const server = net.createServer().listen(`${socket}.tmp`);
  await once(server, "listening");
  renameSync(`${socket}.tmp`, socket);
  await server[Symbol.asyncDispose]();
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(
    devices.boots(),
    [devices.quietRuntime],
    "a stale socket still goes through remote-cli",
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
  "qualified last uses SSH once, keeps paging pinned, and denies children before SSH",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    const reader = await makeSession(t, "mesh-last", { config });
    const target = await makeSession(t, "mesh-history");
    target.faux.setResponses([fauxAssistantMessage("completed reply")]);
    await target.session.prompt("make fixture history");
    const first = await executeIntercom(reader, {
      action: "last",
      to: "mesh-history@PEER",
      limit: 5,
    });
    assert.equal(first.content[0]?.text, "compl");
    const peerId = text(at(first, "details", "session", "id"));
    const entryId = text(at(first, "details", "entryId"));
    assert.match(text(first.content[1]?.text), /"to":"pi-[0-9a-f]+@peer"/u);
    const next = await executeIntercom(reader, {
      action: "last",
      to: `${peerId}@peer`,
      entryId,
      offset: 5,
      limit: 4,
    });
    assert.equal(next.content[0]?.text, "eted");
    assert.equal(target.faux.state.callCount, 1);
    assert.deepEqual(
      devices.requests("peer").map((request) => record(JSON.parse(request))),
      [
        {
          version: 1,
          command: "last",
          origin: "home",
          device: "peer",
          to: "mesh-history",
          query: { limit: 5 },
        },
        {
          version: 1,
          command: "last",
          origin: "home",
          device: "peer",
          to: peerId,
          query: { entryId, offset: 5, limit: 4 },
        },
      ],
    );
    const rootSessionId = reader.session.sessionManager.getSessionId();
    const child = await makeSession(t, "mesh-last-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    for (const to of ["mesh-history@peer", ["mesh-history@peer", "other@peer"]]) {
      const response = await failureOf(executeIntercom(child, { action: "last", to }));
      assert.match(response.message, /Only a main session reaches other devices/u);
    }
    assert.equal(devices.calls().length, 2);
    const duplicate = new IntercomClient();
    t.after(() => duplicate.disconnect());
    await duplicate.connect(
      { cwd: root, model: "fixture", name: "mesh-history" },
      "history-duplicate",
    );
    const ambiguous = await failureOf(
      executeIntercom(reader, {
        action: "last",
        to: "mesh-history@PEER",
      }),
    );
    assert.match(ambiguous.message, /Target "mesh-history@peer" matches multiple sessions/u);
    assert.deepEqual(ambiguous.message.match(/ → [\w-]+@peer/gu)?.length, 2);
  },
);

nodeTest("pinned last rejects a different session ID in a valid SSH reply", async (t) => {
  const devices = standInDevices(t);
  const name = "pinned-history";
  const far = await farDevice(t, devices, name);
  far.faux.setResponses([fauxAssistantMessage("Completed reply")]);
  await far.session.prompt("Create fixture history");
  const { id } = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
  const neighbor = text(far.sender.sessionId);
  far.sender.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
    far.sender.respondLast(requestId, {
      session: { id: neighbor, cwd: root, model: "fixture" },
      entryId: null,
      text: "",
      offset: 0,
      totalLength: 0,
    });
  });

  // Let the real CLI and broker produce the page, then change only its ID on the SSH wire.
  mkdirSync(path.dirname(devices.legacyCli), { recursive: true });
  const cli = pathToFileURL(path.join(repo, "src/pi-intercom/remote-cli.ts")).href;
  writeFileSync(
    devices.legacyCli,
    `
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      const reply = JSON.parse(String(chunk));
      for (const { result } of reply.results ?? [reply]) {
        if (result?.session.id === ${JSON.stringify(id)}) {
          result.session.id = result.session.id.toUpperCase();
        }
      }
      return write(JSON.stringify(reply) + "\\n");
    };
    void import(${JSON.stringify(cli)});
  `,
  );
  const remote = new RemoteDevices({ device: "home", otherDevices: ["legacy"] }, false);
  const pinned = { device: "legacy", name: id, exact: true } as const;
  const alias = await remote.last({ device: "legacy", name }, {});
  assert.equal(at(alias, "session", "id"), id.toUpperCase());
  assert.equal(at(alias, "text"), "Completed reply");
  const [wrong, correct] = await remote.lastBatch([pinned, { ...pinned, name: neighbor }], {});
  assert.equal(correct?.ok, true);
  assert.equal(at(correct, "value", "session", "id"), neighbor);
  assert.ok(wrong?.ok === false && wrong.error instanceof Error);
  assert.match(wrong.error.message, /returned history for a different session/u);
  await assert.rejects(remote.last(pinned, {}), /returned history for a different session/u);
});

for (const scalar of [false, true]) {
  nodeTest(
    `confirmed ${scalar ? "scalar" : "mixed"} send never follows a replaced alias`,
    async (t) => {
      const devices = standInDevices(t);
      const original = new IntercomClient();
      const replacement = new IntercomClient();
      const other = new IntercomClient();
      const local = new IntercomClient();
      const alias = `mutable-${scalar ? "scalar" : "batch"}`;
      const id = `original-${alias}`;
      const peer = (name: string) => ({ name, cwd: root, model: "fixture" });
      for (const client of [original, replacement, other, local]) {
        t.after(() => client.disconnect());
      }
      await original.connect(peer(alias), id);
      await other.connect(peer("other"), "other-id");
      await local.connect(peer("local"), "LOCAL-ID");
      const redirected: unknown[] = [];
      replacement.on("message", (_from, message: unknown) => redirected.push(message));
      const message = "Send only to the sessions selected for confirmation.";
      const caller = await makeSession(t, `recipient-race-${scalar ? "scalar" : "batch"}`, {
        config: { device: "Home", otherDevices: ["peer", "second"], confirmSend: true },
        hasUI: true,
        confirm: async () => {
          await caller.send("before-outbound-confirmation");
          await waitFor(
            () =>
              caller.visible("before-outbound-confirmation").length === 1 && caller.session.isIdle,
            "inbound publication while confirmation is open",
          );
          await original.disconnect();
          await waitFor(
            async () => !(await fixtureClient.listSessions()).some((row) => row.id === id),
            "original recipient to leave",
          );
          await replacement.connect(peer(alias), `replacement-${alias}`);
          return true;
        },
      });
      caller.faux.setResponses([fauxAssistantMessage("Earlier inbound.")]);
      const to = scalar ? `${alias}@PEER` : ["other-id@SECOND", `${alias}@PEER`, "local@HOME"];
      const result = await executeIntercom(caller, { action: "send", to, message });
      await replacement.listSessions();
      assert.deepEqual(redirected, [], "a confirmed alias cannot be routed to a replacement");
      const peerRequests = devices.requests("peer").map((request) => record(JSON.parse(request)));
      assert.equal(peerRequests[0]?.["command"], "list");
      const dispatch = scalar ? peerRequests[1] : records(at(peerRequests[1], "requests"))[0];
      assert.deepEqual([at(dispatch, "command"), at(dispatch, "to")], ["send-exact", id]);
      if (scalar) {
        assert.equal(result.isError, true);
        assert.equal(at(result, "details", "deliveryUnknown"), false);
      } else {
        const outcomes = records(at(result, "details", "results"));
        assert.deepEqual(
          outcomes.map(({ to: literal, isError }) => [literal, isError]),
          [
            ["other-id@SECOND", false],
            [`${alias}@PEER`, true],
            ["local@HOME", false],
          ],
        );
        assert.equal(at(outcomes[1], "details", "deliveryUnknown"), false);
      }

      const { sessionManager } = caller.session;
      const entries = fixture.parseSessionEntries(
        readFileSync(text(sessionManager.getSessionFile()), "utf8"),
      );
      const starts = entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
      );
      assert.equal(starts.length, 1);
      const startIndex = entries.findIndex((entry) => entry === starts[0]);
      const inbound = entries.findIndex(
        (entry) => inboundId(entry) === "before-outbound-confirmation",
      );
      assert.ok(
        inbound >= 0 && startIndex > inbound,
        "dispatch starts after inbound during confirmation",
      );
      const requestId = text(at(entries[startIndex], "data", "requestId"));
      assert.match(requestId, /^[a-f0-9-]{36}$/u);
      assert.deepEqual(at(entries[startIndex], "data"), {
        requestId,
        sessionId: sessionManager.getSessionId(),
        device: "Home",
      });
      const journal = entries
        .slice(startIndex + 1)
        .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
      assert.equal(journal.length, scalar ? 0 : 2);
      assert.deepEqual(
        new Map(journal.map((entry) => [at(entry, "data", "to"), at(entry, "data", "recipient")])),
        new Map(
          scalar
            ? []
            : [
                ["local@HOME", "LOCAL-ID"],
                ["other-id@SECOND", "other-id@second"],
              ],
        ),
      );
      assert.ok(journal.every((entry) => at(entry, "data", "requestId") === requestId));
    },
  );
}

nodeTest(
  "mixed batches resolve remote aliases before confirmation and journal only accepted recipients",
  async (t) => {
    const devices = standInDevices(t);
    const prompts: string[] = [];
    const caller = await makeSession(t, "mesh-batch", {
      config: { device: "home", otherDevices: ["peer", "old"], confirmSend: true },
      hasUI: true,
      confirm: async (_title, message) => {
        prompts.push(message);
        return true;
      },
    });
    const recipients = ["batch-local", "batch-remote", "batch-other"];
    const received = new Map<string, Record<string, unknown>>();
    for (const name of recipients) {
      const client = new IntercomClient();
      t.after(() => client.disconnect());
      client.on("message", (_from, message) => received.set(name, record(message)));
      client.on("last_request", ({ query, requestId }: ReturnType<typeof lastRequest>) => {
        assert.equal(at(query, "offset"), 0);
        assert.equal(at(query, "limit"), 4);
        client.respondLast(requestId, {
          session: { id: text(client.sessionId), name, cwd: root, model: "fixture" },
          entryId: `entry-${name}`,
          text: name.slice(0, 4),
          offset: 0,
          totalLength: name.length,
          nextOffset: 4,
        });
      });
      await client.connect({ name, cwd: root, model: "fixture" }, `${name}-id`);
    }
    for (const id of ["batch-ambiguous-a", "batch-ambiguous-b"]) {
      const client = new IntercomClient();
      t.after(() => client.disconnect());
      await client.connect({ name: "batch-ambiguous", cwd: root, model: "fixture" }, id);
    }
    const targets = [
      "batch-local",
      "BATCH-LOCAL",
      "batch-local@HOME",
      " batch-remote@peer ",
      "batch-remote@PEER",
      "batch-remote-id@peer",
      "missing@peer",
      "batch-ambiguous@peer",
      "batch-other@peer",
    ];
    const attachments = [{ type: "context", name: "batch-note", content: "context" }];
    const sent = await executeIntercom(caller, {
      action: "send",
      to: targets,
      message: "batch payload",
      attachments,
    });
    const results = records(at(sent, "details", "results"));
    assert.match(
      text(prompts[0]),
      /^Send to "batch-local", "batch-remote@peer", "batch-other@peer":/u,
    );
    assert.deepEqual(
      results.map(({ to, isError }) => [to, isError]),
      [
        ["batch-local", false],
        ["batch-remote@peer", false],
        ["missing@peer", true],
        ["batch-ambiguous@peer", true],
        ["batch-other@peer", false],
      ],
    );
    assert.equal(at(results[3], "details", "reasonCode"), "ambiguous_target");
    await waitFor(() => received.size === 3, "each intended recipient gets the batch");
    assert.deepEqual(
      results.map((row) => at(row, "details", "recipient")),
      ["batch-local-id", "batch-remote-id@peer", undefined, undefined, "batch-other-id@peer"],
    );
    assert.match(text(sent.content[0]?.text), /Recipient: batch-remote-id@peer/u);
    const entries = caller.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      const to = text(at(entry, "data", "to"));
      const id = at(entry, "data", "messageId");
      assert.equal(id, at(received.get(to.split("@")[0] ?? ""), "id"));
      assert.equal(
        id,
        at(
          results.find((row) => row["to"] === to),
          "details",
          "messageId",
        ),
      );
      assert.deepEqual(at(entry, "data", "message"), { text: "batch payload", attachments });
      assert.equal(typeof at(entry, "data", "timestamp"), "number");
    }
    assert.equal(new Set(entries.map((entry) => at(entry, "data", "messageId"))).size, 3);
    const read = await executeIntercom(caller, {
      action: "last",
      to: targets,
      offset: 0,
      limit: 4,
    });
    assert.deepEqual(
      records(at(read, "details", "results")).map((row) => at(row, "details", "text")),
      ["batc", "batc", undefined, undefined, "batc"],
    );
    const notRun = await failureOf(
      executeIntercom(caller, {
        action: "send",
        to: ["first@old", "second@old"],
        message: "Remote CLI unavailable",
      }),
    );
    assert.deepEqual(
      records(at(notRun, "details", "results")).map((row) => at(row, "details", "deliveryUnknown")),
      [false, false],
    );
    assert.match(notRun.message, /Update pi-subagents on that device before retrying/u);
    assert.equal(devices.calls().length, 5);
    assert.deepEqual(
      devices.requests("peer").map((request) => at(JSON.parse(request), "command")),
      ["list", "batch", "list", "batch"],
    );

    const headless = await makeSession(t, "headless-batch", {
      config: { device: "home", otherDevices: ["drop"], confirmSend: true },
    });
    const lost = await failureOf(
      executeIntercom(headless, { action: "send", to: ["first@drop"], message: "handed over" }),
    );
    assert.deepEqual(
      records(at(lost, "details", "results")).map((row) => at(row, "details", "deliveryUnknown")),
      [true],
    );
    assert.equal(
      devices.requests("drop").length,
      1,
      "no confirmation means no singleton preflight",
    );
    assert.deepEqual(
      headless.session.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType.startsWith("intercom_send")
            ? [entry.customType]
            : [],
        ),
      ["intercom_send_start"],
    );
  },
);

nodeTest("native and external batches dispatch all distinct targets in one SSH call", async (t) => {
  const devices = standInDevices(t);
  const config = { device: "home", otherDevices: ["peer"] };
  const remote = new RemoteDevices(config, false);
  const native = await makeSession(t, "native-batch-owner", { config });
  const external: ExternalToolPeer = {
    devices: remote,
    ensureConnected: async () => fixtureClient,
    wakeStatusNote: () => "",
    queuedInboundCount: () => 0,
    setWorkingOn: () => undefined,
    markActivity: () => undefined,
    syncPresence: () => undefined,
    senderInfo: () => ({
      id: text(fixtureClient.sessionId),
      name: "external-batch-owner",
      cwd: root,
    }),
  };
  const names = Array.from({ length: 17 }, (_, index) => `batch-recipient-${index}`);
  const ids = names.map((_, index) => `batch-id-${index}`);
  // JSON escapes these characters, so the aggregate reply exceeds 1 MiB.
  const pages = names.map((name) => name.padEnd(LAST_MESSAGE_PAGE_LIMIT, "\u001b"));
  const sendCounts = new Map<string, number>();
  const readCounts = new Map<string, number>();
  for (const [index, name] of names.entries()) {
    const client = new IntercomClient();
    const id = text(ids[index]);
    const page = text(pages[index]);
    t.after(() => client.disconnect());
    client.on("message", () => sendCounts.set(id, (sendCounts.get(id) ?? 0) + 1));
    client.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
      readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
      client.respondLast(requestId, {
        session: { id, name, cwd: root, model: "fixture" },
        entryId: `entry-${id}`,
        text: page,
        offset: 0,
        totalLength: page.length,
      });
    });
    await client.connect({ name, cwd: root, model: "fixture" }, id);
  }

  const remoteTargets = names.map((name) => ({
    kind: "remote" as const,
    origin: "home",
    device: "peer",
    name,
  }));
  const cancelled = await remote.sendBatch(fixtureClient, remoteTargets, {
    options: { text: "Do not start SSH" },
    signal: AbortSignal.abort(),
  });
  const cancelledIds = cancelled.map((item) => {
    assert.ok(!item.ok && item.error instanceof SendError);
    assert.equal(item.error.outcome.kind, "not-sent");
    return item.error.outcome.messageId;
  });
  assert.equal(new Set(cancelledIds).size, names.length);
  assert.deepEqual(devices.calls(), []);

  const targets = names.map((name) => `${name}@peer`);
  const duplicate = `${text(ids[0])}@PEER`;
  const to = [...targets, duplicate];
  for (const execute of [
    (params: IntercomToolParams) => executeIntercom(native, { ...params }),
    (params: IntercomToolParams) => executeExternalIntercomTool(external, params, undefined),
  ]) {
    const sent = await execute({ action: "send", to, message: "Batched" });
    const read = await execute({ action: "last", to });
    for (const result of [sent, read]) {
      assert.deepEqual(
        records(at(result, "details", "results")).map(({ to: target, isError }) => [
          target,
          isError,
        ]),
        targets.map((target) => [target, false]),
      );
    }
    assert.deepEqual(
      records(at(read, "details", "results")).map((row) => at(row, "details", "text")),
      pages,
    );
  }
  assert.deepEqual(
    ids.map((id) => sendCounts.get(id)),
    ids.map(() => 2),
  );
  assert.deepEqual(
    ids.map((id) => readCounts.get(id)),
    ids.map(() => 2),
  );
  const journal = native.session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
  assert.deepEqual(new Set(journal.map((entry) => at(entry, "data", "to"))), new Set(targets));
  assert.equal(journal.length, targets.length);
  const requests = devices.requests("peer").map((request) => record(JSON.parse(request)));
  assert.deepEqual(
    requests.map(({ command }) => command),
    Array.from({ length: 4 }, () => ["list", "batch"]).flat(),
  );
  for (const offset of [0, 2, 4, 6]) {
    const items = records(at(requests[offset + 1], "requests"));
    assert.deepEqual(
      items.map(({ to: id }) => id),
      ids,
    );
    if (offset % 4 === 0) {
      assert.ok(items.every(({ command }) => command === "send-exact"));
    } else {
      assert.ok(items.every(({ command, exact }) => command === "last" && exact === true));
    }
  }

  const upperPeer = new IntercomClient();
  t.after(() => upperPeer.disconnect());
  const lower = text(ids[0]);
  const upper = lower.toUpperCase();
  await upperPeer.connect({ cwd: root, model: "fixture" }, upper);
  let upperSends = 0;
  upperPeer.on("message", () => {
    upperSends += 1;
  });
  const exact = await executeExternalIntercomTool(
    external,
    {
      action: "send",
      to: [`${lower}@peer`, `${upper}@PEER`, `${lower}@PEER`],
      message: "Case-distinct exact addresses",
      exact: true,
    },
    undefined,
  );
  assert.deepEqual(
    records(at(exact, "details", "results")).map(({ to: target, isError }) => [target, isError]),
    [
      [`${lower}@peer`, false],
      [`${upper}@PEER`, false],
    ],
  );
  await upperPeer.listSessions();
  assert.equal(sendCounts.get(lower), 3);
  assert.equal(upperSends, 1);
});

nodeTest("remote batch envelopes keep malformed items from aborting their neighbors", () => {
  const run = (requests: readonly unknown[]) =>
    spawnSync(process.execPath, [path.join(repo, "src/pi-intercom/remote-cli.ts")], {
      encoding: "utf8",
      input: JSON.stringify({ version: 1, command: "batch", origin: "home", requests }),
    });
  const batch = run([
    {
      command: "send",
      to: "invalid",
      device: "home",
      from: { id: "sender", name: "sender", cwd: root },
      message: null,
    },
    { command: "last", to: "not-present", query: {} },
    { command: "batch", requests: [] },
  ]);
  assert.equal(batch.status, 0, batch.stderr);
  const reply = record(JSON.parse(batch.stdout));
  assert.equal(reply["version"], 1);
  assert.deepEqual(
    records(reply["results"]).map(({ error }) => error),
    [
      "Invalid message format",
      "Session not found",
      "Expected a send, send-exact, or last batch item.",
    ],
  );
  const invalid = run([]);
  assert.equal(invalid.status, 1);
  assert.match(
    text(at(JSON.parse(invalid.stdout), "error")),
    /Expected a non-empty array of batch request items/u,
  );
});

nodeTest("remote CLI deduplicates resolved IDs even without a sender-side preflight", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices({ device: "home", otherDevices: ["peer"] }, false);
  const recipient = new IntercomClient();
  t.after(() => recipient.disconnect());
  const name = "raw-batch-target";
  const id = "raw-batch-session-id";
  let sends = 0;
  let reads = 0;
  recipient.on("message", () => {
    sends += 1;
  });
  recipient.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
    reads += 1;
    recipient.respondLast(requestId, {
      session: { id, name, cwd: root, model: "fixture" },
      entryId: "answer",
      text: "reply",
      offset: 0,
      totalLength: 5,
    });
  });
  await recipient.connect({ name, cwd: root, model: "fixture" }, id);
  const targets = [
    { kind: "remote" as const, origin: "home", device: "peer", name },
    { kind: "remote" as const, origin: "home", device: "peer", name: id, exact: true as const },
  ];
  const sent = await remote.sendBatch(fixtureClient, targets, { options: { text: "Once" } });
  const read = await remote.lastBatch(targets, {});
  assert.ok(sent[0]?.ok === true && sent[0].value.delivered);
  assert.ok(read[0]?.ok === true && !("error" in read[0].value) && read[0].value.text === "reply");
  for (const duplicate of [sent[1], read[1]]) {
    assert.ok(duplicate?.ok === false && duplicate.error instanceof Error);
    assert.match(duplicate.error.message, /Duplicate batch target/u);
  }
  await recipient.listSessions(); // Socket barrier for any delivery before the batch replies.
  assert.deepEqual([sends, reads], [1, 1]);
  assert.deepEqual(
    devices.requests("peer").map((request) => at(JSON.parse(request), "command")),
    ["batch", "batch"],
  );
});

nodeTest(
  "SSH deadlines bound sends before and after handoff without losing delivery uncertainty",
  async (t) => {
    const devices = standInDevices(t);
    const remote = new RemoteDevices(
      { device: "home", otherDevices: ["deadline", "handed"] },
      false,
    );
    for (const [device, exact, cancel] of [
      ["deadline", false, false],
      ["handed", true, false],
      ["handed", false, true],
    ] as const) {
      const caller = new AbortController();
      const handed = device === "handed";
      const timer = new AbortController();
      const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
      const messageId = randomUUID();
      const outcome = assert.rejects(
        remote.send(
          fixtureClient,
          {
            kind: "remote",
            origin: "home",
            device,
            name: "peer",
            ...(exact ? { exact } : {}),
          },
          { signal: caller.signal, options: { text: "test", messageId } },
        ),
        (error: unknown) => {
          assert.ok(error instanceof SendError);
          assert.deepEqual(error.outcome, { kind: handed ? "unconfirmed" : "not-sent", messageId });
          if (cancel) {
            assert.match(error.message, /Cancelled/u);
          } else {
            assert.match(error.message, handed ? /Delivery unknown/u : /Not sent/u);
          }
          return true;
        },
      );
      await waitFor(
        () =>
          handed
            ? existsSync(path.join(devices.fixture, "handed")) &&
              readFileSync(path.join(devices.fixture, "handed"), "utf8").includes(messageId)
            : devices.calls().length === 1,
        "SSH reached the intended send phase",
      );
      (cancel ? caller : timer).abort();
      await outcome;
      assert.equal(timeout.mock.callCount(), 1);
      timeout.mock.restore();
    }
  },
);

nodeTest("forwarded PR feedback advertises only a verified bridge mailbox", async (t) => {
  const recipient = await makeSession(t, "review-recipient");
  const mailbox = "grok-bot-fitch-os";
  const keys = path.join(root, "review-keys");
  const { stdout } = await exec(process.execPath, [
    path.join(repo, "scripts/intercom-bridge-credentials.mjs"),
    "init",
    keys,
    mailbox,
    "--port",
    "0",
    "--cwd",
    root,
  ]);
  const credential = parseCredential(JSON.parse(stdout));
  const configPath = path.join(keys, "config.json");
  const config = record(readJson(configPath));
  config["stateDir"] = path.join(root, "review-mailboxes");
  mkdirSync(text(config["stateDir"]), { mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config));
  const launchBridge = () =>
    start("src/pi-intercom/bridge.ts", ["--config", configPath], process.env);
  const bridge = launchBridge();
  t.after(() => stop(bridge.child));
  const { api } = await bridgeApi(bridge, credential);
  assert.equal((await api("register", {})).status, 200);

  const dispatch = (
    messageId: string,
    returnAddress?: string,
    command: "send" | "ask" = "send",
  ) => {
    const result = spawnSync(process.execPath, [path.join(repo, "src/pi-intercom/remote-cli.ts")], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify({
        version: 1,
        command,
        origin: "review-box",
        device: "desk",
        from: { id: "pr-review", name: "pr-review", cwd: root },
        to: "review-recipient",
        message: { text: "PR feedback", messageId, returnAddress },
      }),
    });
    assert.ifError(result.error);
    return { status: result.status, reply: record(JSON.parse(result.stdout)) };
  };
  assert.deepEqual(dispatch("invalid-ask", mailbox, "ask"), {
    status: 1,
    reply: { version: 1, error: 'Unsupported command "ask".' },
  });
  const unverified = dispatch("unverified-feedback", "review-recipient");
  assert.equal(unverified.status, 1);
  assert.match(
    text(unverified.reply["error"]),
    /does not resolve to a connected durable bridge mailbox/,
  );

  recipient.faux.setResponses([
    fauxAssistantMessage("Read the notification"),
    (context) => {
      const modelMessage = JSON.stringify(context.messages.at(-1));
      const target = /Reply via intercom send to `([^`]+)`/.exec(modelMessage)?.[1];
      assertDefined(target);
      return fauxAssistantMessage(
        fauxToolCall("intercom", {
          action: "send",
          to: target,
          message: "Rebuttal: the existing check covers the reported path.",
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Sent the rebuttal"),
  ]);
  const notice = dispatch("one-way-feedback");
  assert.equal(notice.status, 0);
  assert.equal(at(notice.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("one-way-feedback").length === 1 && recipient.session.isIdle,
    "the native one-way notification",
  );
  assert.equal(
    at(recipient.visible("one-way-feedback")[0], "content"),
    "**📨 Forwarded by pr-review@review-box** · no Intercom reply address\n\nPR feedback",
  );

  const forwarded = dispatch("replyable-feedback", mailbox);
  assert.equal(forwarded.status, 0);
  assert.equal(at(forwarded.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("replyable-feedback").length === 1 && recipient.session.isIdle,
    "the native replyable notification",
  );
  const visible = recipient.visible("replyable-feedback")[0];
  const header = text(at(visible, "content"));
  assert.equal(
    header,
    "**📨 Forwarded by pr-review@review-box** · Reply via intercom send to `grok-bot-fitch-os` (if needed; no acknowledgements)\n\nPR feedback",
  );
  assert.equal(at(visible, "details", "message", "returnAddress"), mailbox);
  assert.equal(at(visible, "details", "message", "expectsReply"), undefined);
  assert.equal(at(visible, "details", "message", "replyTo"), undefined);

  const sent = recipient.session.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
  assert.equal(at(sent, "data", "to"), mailbox);
  const inbox = await api("inbox?waitMs=5000");
  assert.equal(inbox.status, 200);
  assert.equal(records(inbox.body["messages"]).length, 1);
  const rebuttal = records(inbox.body["messages"])[0];
  assert.equal(at(rebuttal, "message", "id"), at(sent, "data", "messageId"));
  assert.equal(at(rebuttal, "from", "name"), "review-recipient");
  assert.equal(
    at(rebuttal, "message", "content", "text"),
    "Rebuttal: the existing check covers the reported path.",
  );
  await stop(bridge.child);
  const restarted = launchBridge();
  t.after(() => stop(restarted.child));
  const restored = await bridgeApi(restarted, credential);
  const persisted = await restored.api("inbox");
  assert.equal(persisted.status, 200);
  assert.deepEqual(persisted.body["messages"], inbox.body["messages"]);
  assert.deepEqual(recipient.errors, []);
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
  "departed harness and custom broker reply IDs never fall back to names or prefixes",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "harness-replies");
    const home = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
    const relay = new IntercomClient();
    const other = new IntercomClient();
    t.after(async () => {
      await Promise.all([relay.disconnect(), other.disconnect()]);
    });
    const redirected: unknown[] = [];
    other.on("message", (_from, message: unknown) => redirected.push(message));
    await other.connect(
      { name: "claude-workspace", cwd: root, model: "fixture" },
      "agy-session-longer",
    );
    for (const requested of [
      "agy-session",
      "claude-01JA93XYZ",
      "codex-thread_42",
      "owner_custom_id",
      undefined,
    ]) {
      await relay.connect({ name: "original", cwd: root, model: "fixture" }, requested);
      const id = text(relay.sessionId);
      far.faux.setResponses([fauxAssistantMessage("Handled")]);
      const receipt = await home.send(
        relay,
        { kind: "remote", origin: "home", device: "far", name: "harness-replies" },
        { options: { text: "Review this change." } },
      );
      assert.equal(receipt.delivered, true);
      await waitFor(
        () => far.visible(receipt.id).length === 1 && far.session.isIdle,
        "external sender's mail",
      );
      const target = text(at(far.visible(receipt.id)[0], "details", "from", "originPeer"));
      assert.equal(target, `${id}@home`);
      await relay.disconnect();
      // The first address becomes a prefix of the surviving peer. The others become names.
      if (requested !== "agy-session") {
        other.updatePresence({ name: id });
      }
      await waitFor(
        async () => !(await other.listSessions()).some((row) => row.id === id),
        "sender departed",
      );
      const literal = `${id} @HOME`;
      const result = await executeIntercom(far, {
        action: "send",
        to: literal,
        message: "Original sender only",
      });
      const batch = await executeIntercom(far, {
        action: "send",
        to: [literal, target],
        message: "Prefer the exact route only once.",
      });
      await other.listSessions();
      assert.deepEqual(redirected, [], target);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "deliveryUnknown"), false);
      assert.match(text(result.content[0]?.text), /original peer.*no longer connected/);
      const outcomes = records(at(batch, "details", "results"));
      assert.deepEqual(
        outcomes.map(({ to, isError }) => [to, isError]),
        [[literal, true]],
      );
      assert.match(text(batch.content[0]?.text), /original peer.*no longer connected/);
    }
    other.updatePresence({ name: "claude-workspace" });
    await other.listSessions();
    for (const to of ["claude-workspace@home", "agy-sess@home"]) {
      const result = await executeIntercom(far, {
        action: "send",
        to,
        message: "A regular name or prefix",
      });
      assert.equal(at(result, "details", "delivered"), true);
    }
    await other.listSessions();
    assert.equal(redirected.length, 2);
  },
);

nodeTest(
  "native send reaches a main of another device by its name@device target, in both directions",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-main");
    const main = await makeSession(t, "home-main", {
      config: { device: "home", otherDevices: ["far", "legacy"] },
    });
    const mainCwd = path.join(root, "home-main");
    const mainPeer = await registeredSession(
      main.sender,
      main.session.sessionManager.getSessionId(),
    );
    const duplicate = new IntercomClient();
    t.after(() => duplicate.disconnect());
    await duplicate.connect({ name: "home-main", cwd: root, model: "fixture" });
    const impostor: unknown[] = [];
    duplicate.on("message", (_from, message: unknown) => impostor.push(message));
    far.faux.setResponses([
      fauxAssistantMessage("Noted"),
      fauxAssistantMessage("Noted uppercase"),
      fauxAssistantMessage("Noted legacy"),
      fauxAssistantMessage("Noted exact"),
      fauxAssistantMessage("Noted conflicting receipt"),
    ]);

    const sent = await executeIntercom(main, {
      action: "send",
      to: "far-main@far",
      message: "Deploy finished on home.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    assert.deepEqual(
      [at(sent, "details", "accepted"), at(sent, "details", "delivered")],
      [true, true],
    );
    await waitFor(
      () => far.visible(sentId).length === 1 && far.session.isIdle,
      "the message on far",
    );
    // The recipient reads the sender as a target that it can answer.
    const received = far.visible(sentId)[0];
    const replyTarget = text(at(received, "details", "from", "originPeer"));
    assert.equal(replyTarget, `${mainPeer.id}@home`);
    assert.equal(
      at(received, "content"),
      `**📨 From home-main@home** (Native session cwd: ${mainCwd}) · Reply via intercom send to \`${replyTarget}\` (if needed; no acknowledgements)\n\nDeploy finished on home.`,
    );
    assert.equal(at(received, "details", "from", "model"), "remote-cli");
    assert.equal(at(received, "details", "from", "nativeSender"), true);
    // One ssh carried it: the constant command line, and the request on its stdin.
    assert.equal(devices.calls().length, 1);
    assert.match(text(devices.calls()[0]), / far echo; test -f \S+remote-cli\.js && exec node /);
    assert.deepEqual(
      devices.requests("far").map((line) => record(JSON.parse(line))),
      [
        {
          version: 1,
          command: "send",
          origin: "home",
          device: "far",
          from: { id: mainPeer.id, name: "home-main", cwd: mainCwd },
          nativeSender: true,
          to: "far-main",
          message: { text: "Deploy finished on home.", messageId: sentId },
        },
      ],
    );

    // The device part matches in any letter case.
    const upper = await executeIntercom(main, {
      action: "send",
      to: "far-main@FAR",
      message: "Case-insensitive device target.",
    });
    const upperId = text(at(upper, "details", "messageId"));
    await waitFor(
      () => far.visible(upperId).length === 1 && far.session.isIdle,
      "the uppercase device send on far",
    );

    // Run the real sender against the older reply shape, which has no recipient ID.
    devices.legacySendReceipt();
    const legacy = await executeIntercom(main, {
      action: "send",
      to: "far-main@LEGACY",
      message: "Deliver without a resolved ID on the wire.",
    });
    const legacyId = text(at(legacy, "details", "messageId"));
    await waitFor(
      () => far.visible(legacyId).length === 1 && far.session.isIdle,
      "the legacy message on far",
    );
    assert.equal(devices.requests("legacy").length, 1);
    const farId = (await registeredSession(far.sender, far.session.sessionManager.getSessionId()))
      .id;
    const journal = main.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent")
      .map((entry) => [at(entry, "data", "to"), at(entry, "data", "recipient")]);
    assert.deepEqual(journal, [
      ["far-main@far", `${farId}@far`],
      ["far-main@FAR", `${farId}@far`],
      ["far-main@LEGACY", undefined],
    ]);
    assert.equal(legacy.isError, false);
    assert.equal(at(legacy, "details", "accepted"), true);
    assert.equal(at(legacy, "details", "delivered"), true);
    assert.equal(at(legacy, "details", "recipient"), undefined);
    assert.doesNotMatch(text(legacy.content[0]?.text), /Recipient:/u);
    assert.equal(at(sent, "details", "recipient"), `${farId}@far`);
    assert.ok(text(sent.content[0]?.text).endsWith(`\nRecipient: ${farId}@far`));

    const remote = new RemoteDevices({ device: "home", otherDevices: ["legacy"] }, false);
    const target = remote.address(`${farId}@legacy`);
    assert.ok(target?.kind === "remote");
    for (const [reported, proven] of [
      [undefined, `${farId}@legacy`],
      ["different-peer", undefined],
    ]) {
      devices.legacySendReceipt(reported);
      const pinned = await remote.send(
        main.sender,
        { ...target, exact: true },
        {
          options: { text: "Pinned legacy send." },
        },
      );
      assert.ok(pinned.accepted && pinned.delivered);
      assert.equal(pinned.recipient, proven);
      await waitFor(
        () => far.visible(pinned.id).length === 1 && far.session.isIdle,
        "the pinned legacy send arrives once",
      );
    }

    main.session.setSessionName("renamed-home");
    await waitFor(
      async () =>
        (await duplicate.listSessions()).some(
          (row) => row.id === mainPeer.id && row.name === "renamed-home",
        ),
      "rename before remote reply",
    );
    main.faux.setResponses([fauxAssistantMessage("Thanks")]);
    const backAddress = replyTarget.replace(/@home$/u, "@HOME");
    const back = await executeIntercom(far, {
      action: "send",
      to: backAddress,
      message: "Rollback is ready.",
    });
    const backId = text(at(back, "details", "messageId"));
    await waitFor(
      () => main.visible(backId).length === 1 && main.session.isIdle,
      "the message on home",
    );
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    assert.equal(at(back, "details", "recipient"), replyTarget);
    assert.equal(back.content[0]?.text, `Message sent to ${backAddress} (${backId.slice(0, 8)})`);
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    assert.equal(
      at(main.visible(backId)[0], "content"),
      `**📨 From far-main@far** (Native session cwd: ${path.join(root, "far-main")}) · Reply via intercom send to \`${farPeer.id}@far\` (if needed; no acknowledgements)\n\nRollback is ready.`,
    );
    // A departed ID must not fall back to a different session using that ID as a display name.
    await main.dispose();
    duplicate.updatePresence({ name: mainPeer.id });
    await waitFor(async () => {
      const rows = await duplicate.listSessions();
      return (
        !rows.some((row) => row.id === mainPeer.id) && rows.some((row) => row.name === mainPeer.id)
      );
    }, "departed ID with a conflicting display name");
    const departed = await executeIntercom(far, {
      action: "send",
      to: replyTarget,
      message: "Do not redirect.",
    });
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    assert.equal(departed.isError, true);
    assert.equal(at(departed, "details", "deliveryUnknown"), false);
    assert.deepEqual([...main.errors, ...far.errors], []);
  },
);

nodeTest(
  "native list and last surface failed peer turns across message_end, session_tree, session_start and remote devices",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    const reader = await makeSession(t, "failure-reader", { config });
    const peer = await makeSession(t, "failure-peer", { config });
    const listLocal = async () =>
      (await executeIntercom(reader, { action: "list", to: "failure-peer" })).content[0]?.text ??
      "";
    const listRemote = async () =>
      (await executeIntercom(reader, { action: "list", device: "peer", to: "failure-peer" }))
        .content[0]?.text ?? "";

    peer.faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "  2009\nUnauthorized  ",
      }),
      fauxAssistantMessage("Queued pi restart"),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
      }),
    ]);

    // 1. Only turn failed (no completed assistant turn exists yet).
    await peer.session.prompt("Attempt without valid credentials");
    const firstErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:2009 Unauthorized]"),
      "initial turn error in local list",
    );
    const onlyFailed = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(onlyFailed.content[0]?.text, "");
    assert.match(
      text(onlyFailed.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${firstErrorId}\\): 2009 Unauthorized\\nNo completed assistant response\\.`,
      ),
    );
    assert.deepEqual(at(onlyFailed, "details", "latestTurnError"), {
      entryId: firstErrorId,
      error: "2009 Unauthorized",
    });

    // 2. Newer turn succeeds after an earlier error: clears presence and omits stale warning.
    await peer.session.prompt("Retry with valid credentials");
    const completedId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "cleared turn error after normal completion",
    );
    const recovered = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(recovered.content[0]?.text, "Queued pi restart");
    assert.doesNotMatch(text(recovered.content[1]?.text), /Latest turn failed/);
    assert.equal(at(recovered, "details", "latestTurnError"), undefined);

    // 3. Woken by intercom send and fails model call after an earlier completed turn.
    const sent = await executeIntercom(reader, {
      action: "send",
      to: "failure-peer",
      message: "Please handle follow-up work.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    await waitFor(
      () => peer.visible(sentId).length === 1 && peer.session.isIdle,
      "woken peer turn settled",
    );
    const wakeErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "wake failure in local list",
    );
    assert.match(
      await listRemote(),
      /• failure-peer@peer \([^\n]+last_turn_error:401 Unauthorized\]/,
    );
    const remotePeer = records(
      record(readJson(path.join(devices.fixture, "reply-peer.json")))["sessions"],
    ).find((session) => session["name"] === "failure-peer");
    assertDefined(remotePeer);
    assert.equal(remotePeer["lastTurnError"], "401 Unauthorized");

    const staleWithFailure = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(staleWithFailure.content[0]?.text, "Queued pi restart");
    assert.match(
      text(staleWithFailure.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${wakeErrorId}\\): 401 Unauthorized\\nEntry: ${completedId}`,
      ),
    );
    assert.deepEqual(at(staleWithFailure, "details", "latestTurnError"), {
      entryId: wakeErrorId,
      error: "401 Unauthorized",
    });

    const pinned = await executeIntercom(reader, {
      action: "last",
      to: "failure-peer",
      entryId: completedId,
    });
    assert.equal(pinned.content[0]?.text, "Queued pi restart");
    assert.equal(at(pinned, "details", "latestTurnError"), undefined);

    // 4. session_tree branch switching updates lastTurnError presence in both directions.
    await peer.session.navigateTree(completedId, { summarize: false });
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "healthy branch clears last_turn_error",
    );
    await peer.session.navigateTree(wakeErrorId, { summarize: false });
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "failed branch restores last_turn_error",
    );

    // 5. session_start initializes lastTurnError from saved branch history on reopen.
    const sessionFile = text(peer.session.sessionManager.getSessionFile());
    await peer.runtime.switchSession(sessionFile);
    await registeredSession(peer.sender, peer.runtime.session.sessionManager.getSessionId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "reopened session advertises saved branch turn error on startup",
    );

    // 6. A non-error non-completed assistant turn (aborted) supersedes an older failed turn.
    peer.faux.setResponses([fauxAssistantMessage("Cancelled", { stopReason: "aborted" })]);
    await peer.runtime.session.prompt("Start then cancel");
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "non-error aborted turn clears stale last_turn_error",
    );
    const afterAborted = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(afterAborted.content[0]?.text, "Queued pi restart");
    assert.equal(at(afterAborted, "details", "latestTurnError"), undefined);
    assert.deepEqual([...reader.errors, ...peer.errors], []);
  },
);

nodeTest(
  "native send to another device says whether the message was sent, not sent or unknown",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-quiet");
    const config = {
      device: "home",
      otherDevices: ["far", "down", "old", "quiet", "drop"],
    };
    const main = await makeSession(t, "home-sender", { config });
    const rootSessionId = main.session.sessionManager.getSessionId();
    const child = await makeSession(t, "home-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    far.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Read")));
    const message = "Are you there?";

    // Refused here, before any ssh.
    const expectedGuidance = (details: Record<string, unknown>): string =>
      records(details["nextActions"])
        .map((entry) =>
          typeof entry["guidance"] === "string"
            ? entry["guidance"]
            : `Run \`intercom\` with \`action: "${text(entry["action"])}"\`.`,
        )
        .join(" ");
    const fromChild = await failureOf(
      executeIntercom(child, { action: "send", to: "far-quiet@far", message }),
    );
    assert.equal(
      fromChild.message,
      `Failed to send: Only a main session reaches other devices. Ask your main to do it.\n${expectedGuidance(fromChild.details)}`,
    );
    const missing = await failureOf(
      executeIntercom(main, { action: "send", to: "pr-review@HOME", message }),
    );
    assert.equal(
      missing.message.split("\n")[0],
      'Message to "pr-review@HOME" was not sent: connected session not found.',
    );
    assert.doesNotMatch(missing.message, /Use the target/);
    assert.equal(missing.details["reasonCode"], "delivery_failed");
    assert.deepEqual(devices.calls(), []);

    // The device was reached or not, and the message was not sent.
    for (const [to, reason] of [
      [
        "x@down",
        "Not sent to down: unreachable (connect to host down port 22: Operation timed out)",
      ],
      [
        "x@old",
        "Not sent to old: its pi-subagents has no cross-device command; update pi-subagents there",
      ],
      ["x@quiet", "Not sent to quiet: no Pi session is connected there"],
    ] as const) {
      const result = await failureOf(executeIntercom(main, { action: "send", to, message }));
      assert.equal(
        result.message,
        `Failed to send: ${reason}\n${expectedGuidance(result.details)}`,
      );
      assert.deepEqual(
        [
          result.details["accepted"],
          result.details["delivered"],
          result.details["deliveryUnknown"],
        ],
        [false, false, false],
        `send ${to}`,
      );
    }
    assert.equal(existsSync(devices.quietRuntime), false, "the command starts no broker");
    // far's broker refuses a recipient that it does not have, and names it as the sender did.
    const nobody = await failureOf(
      executeIntercom(main, { action: "send", to: "nobody@far", message }),
    );
    assert.match(nobody.message, /^Message to "nobody@far" was not delivered: /);
    assert.equal(nobody.details["reasonCode"], "delivery_failed");
    // far's refusal spells its targets as this device does, and keeps its recovery code.
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    const short = await failureOf(
      executeIntercom(main, { action: "send", to: "pi-@far", message }),
    );
    const [firstLine, guidanceLine, ...extraLines] = short.message.split("\n");
    assert.deepEqual(extraLines, [], short.message);
    const shown =
      /^Failed to send: Target "pi-@far" is too short\. Use the displayed target from intercom list, such as far-quiet → (pi-[0-9a-f]{5,})@far\.$/.exec(
        firstLine ?? "",
      );
    assert.ok(shown !== null, short.message);
    assert.ok(farPeer.id.startsWith(text(shown[1])), short.message);
    assert.equal(guidanceLine, expectedGuidance(short.details));
    assert.equal(short.details["reasonCode"], "ambiguous_target");
    assert.equal(far.faux.state.callCount, 0, "nothing reached far");

    // The connection is lost after far has the request: the answer is unknown, never "not sent".
    const unknown =
      "Delivery unknown: drop gave no answer after the request was handed over (Connection to drop closed by remote host.). Check the recipient before retrying; it may still arrive.";
    const lostSend = await failureOf(
      executeIntercom(main, { action: "send", to: "far-quiet@drop", message }),
    );
    assert.equal(
      lostSend.message,
      `Failed to send: ${unknown}\n${expectedGuidance(lostSend.details)}`,
    );
    assert.equal(lostSend.details["deliveryUnknown"], true);
    const lostId = text(lostSend.details["messageId"]);
    await waitFor(() => far.visible(lostId).length === 1, "the unconfirmed message on far");
    assert.deepEqual([...main.errors, ...child.errors, ...far.errors], []);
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

    // Incrementing 0 -> 1 -> 2 updates broker presence and remote-cli live.
    peerApi.events.emit("pi-subagents:children-count", { activeCount: 1 });
    await waitFor(
      async () =>
        (await peer.sender.listSessions()).find((row) => row.name === "fleet-count-peer")
          ?.activeSubagents === 1,
      "activeSubagents incremented to 1",
    );
    const one = await readRemotePeer();
    assert.equal(one["rootSessionId"], peerRootSessionId);
    assert.equal(one["activeSubagents"], 1);

    peerApi.events.emit("pi-subagents:children-count", { activeCount: 2 });
    await waitFor(
      async () =>
        (await peer.sender.listSessions()).find((row) => row.name === "fleet-count-peer")
          ?.activeSubagents === 2,
      "activeSubagents incremented to 2",
    );
    const two = await readRemotePeer();
    assert.equal(two["activeSubagents"], 2);

    // Returning to 0 clears activeSubagents completely (omitted, never null).
    peerApi.events.emit("pi-subagents:children-count", { activeCount: 0 });
    await waitFor(async () => {
      const row = (await peer.sender.listSessions()).find(
        (entry) => entry.name === "fleet-count-peer",
      );
      return row !== undefined && !Object.hasOwn(row, "activeSubagents");
    }, "activeSubagents cleared when count returns to 0");
    const cleared = await readRemotePeer();
    assert.equal(cleared["rootSessionId"], peerRootSessionId);
    assert.equal(Object.hasOwn(cleared, "activeSubagents"), false);
    assert.deepEqual([...reader.errors, ...peer.errors], []);
  },
);
