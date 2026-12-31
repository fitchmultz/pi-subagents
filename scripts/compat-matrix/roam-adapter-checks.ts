import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { roamTools } from "../../src/durable/peer-contract.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { parseBrokerTarget } from "../../src/pi-intercom/broker/targets.ts";
import {
  assertArray,
  assertDeepSame,
  assertFunction,
  assertRecord,
  assertSame,
  assertString,
  callAsyncMethod,
  callMethod,
  createShortTempDir,
  getProp,
  importDynamicModule,
  pollUntil,
  removeTempDir,
} from "./common.ts";
import {
  allConversationEntries,
  createRoutedResponder,
  findToolResults,
  lastNonSystemMessage,
  latestUserText,
  messageText,
  parseToolResultMessageJson,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";
import type { RoamHost } from "./cell-roam.ts";

const marker = "placement.txt";
const fixtureDevice = "test";

interface RecordedWireTarget {
  readonly target: string;
  readonly exact: boolean;
}

interface RecordedSend extends RecordedWireTarget {
  readonly messageId: string;
}

interface BrokerState {
  projectFolder: string;
  readonly unrelatedFolder: string;
  readonly sent: RecordedSend[];
  readonly lastRequests: RecordedWireTarget[];
}

interface BatchDropCoordinator {
  otherAnswered: boolean;
  pendingSocket: Socket | undefined;
}

function brokerSessions(state: BrokerState) {
  return [
    { id: "peer", name: "Editor", cwd: state.projectFolder, model: "faux", lastReader: true },
    {
      id: "peer-offline",
      name: "Offline",
      cwd: state.projectFolder,
      model: "faux",
      lastReader: true,
    },
    {
      id: "peer-other",
      name: "Other",
      cwd: state.unrelatedFolder,
      projectId: "unrelated-project",
      model: "faux",
      lastReader: true,
    },
    {
      id: "peer-drop",
      name: "Drop",
      cwd: state.unrelatedFolder,
      projectId: "unrelated-project",
      model: "faux",
    },
    {
      id: "peer-batch-drop",
      name: "BatchDrop",
      cwd: state.unrelatedFolder,
      projectId: "unrelated-project",
      model: "faux",
    },
  ];
}

function handleBrokerSend(
  socket: Socket,
  msg: Record<string, unknown>,
  state: BrokerState,
  batchDrop: BatchDropCoordinator,
) {
  const parsed = parseBrokerTarget(msg);
  assert.ok(parsed !== undefined, `broker send target: ${JSON.stringify(msg)}`);
  const messageId = assertString(getProp(msg["message"], "id"), "broker message ID");
  state.sent.push({ target: parsed.to, exact: parsed.exact === true, messageId });
  switch (parsed.to) {
    case "peer":
    case "Editor":
      writeMessage(socket, { type: "delivered", messageId });
      return;
    case "peer-other":
    case "Other":
      writeMessage(socket, { type: "delivered", messageId });
      batchDrop.otherAnswered = true;
      if (batchDrop.pendingSocket !== undefined) {
        batchDrop.pendingSocket.end();
        batchDrop.pendingSocket = undefined;
      }
      return;
    case "peer-offline":
    case "Offline":
      writeMessage(socket, { type: "delivery_failed", messageId, reason: "offline" });
      return;
    case "peer-drop":
    case "Drop":
      socket.end();
      return;
    case "peer-batch-drop":
    case "BatchDrop":
      if (batchDrop.otherAnswered) {
        socket.end();
      } else {
        batchDrop.pendingSocket = socket;
      }
      return;
    default:
      writeMessage(socket, { type: "delivery_failed", messageId, reason: "not_found" });
  }
}

function handleBrokerLastRequest(socket: Socket, msg: Record<string, unknown>, state: BrokerState) {
  const parsed = parseBrokerTarget(msg);
  assert.ok(parsed !== undefined, `broker last_request target: ${JSON.stringify(msg)}`);
  state.lastRequests.push({ target: parsed.to, exact: parsed.exact === true });
  if (parsed.to === "peer" || parsed.to === "Editor") {
    writeMessage(socket, {
      type: "last_response",
      requestId: msg["requestId"],
      result: {
        session: { id: "peer", name: "Editor", cwd: state.projectFolder, model: "faux" },
        entryId: "entry-peer-1",
        text: "Editor summary.",
        offset: 0,
        totalLength: 15,
      },
    });
  } else if (parsed.to === "peer-offline" || parsed.to === "Offline") {
    writeMessage(socket, {
      type: "last_response",
      requestId: msg["requestId"],
      result: { error: "Peer offline" },
    });
  } else {
    writeMessage(socket, {
      type: "last_response",
      requestId: msg["requestId"],
      result: { error: "No matching peer" },
    });
  }
}

function brokerServer(state: BrokerState) {
  const batchDrop: BatchDropCoordinator = { otherAnswered: false, pendingSocket: undefined };
  return createServer((socket) => {
    socket.on(
      "data",
      createMessageReader(
        (frame) => {
          const msg = assertRecord(frame, "broker request");
          if (msg["type"] === "register") {
            writeMessage(socket, {
              type: "registered",
              sessionId: "roam-test",
              brokerVersion: "2.4.0",
              lastMessages: true,
              lastCancel: 1,
            });
          } else if (msg["type"] === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg["requestId"],
              sessions: brokerSessions(state),
            });
          } else if (msg["type"] === "send") {
            handleBrokerSend(socket, msg, state, batchDrop);
          } else if (msg["type"] === "last_request") {
            handleBrokerLastRequest(socket, msg, state);
          }
        },
        (error) => socket.destroy(error),
      ),
    );
  });
}

async function bridgeConfig(
  host: RoamHost,
  roamRoot: string,
  server: unknown,
  socketPath: string,
  fleetConfigPath: string,
) {
  const api = join(roamRoot, "dist/src/api/v1");
  const { ServerRuntime } = await importDynamicModule(join(api, "server.js"));
  const { plugin } = await importDynamicModule(join(api, "index.js"));
  const token = callMethod(
    assertFunction(plugin, "plugin")("fitchmultz.subagents.bridge"),
    "registry",
    "host-adapters",
    { version: 1 },
  );
  const runtime = await callAsyncMethod(
    getProp(server, "host"),
    "registry",
    ServerRuntime,
    host.backgroundContext,
  );
  writeFileSync(fleetConfigPath, JSON.stringify({ device: fixtureDevice, otherDevices: [] }));
  const file = join(
    assertString(getProp(server, "dataDir"), "server.dataDir"),
    "fitchmultz.subagents.bridge.json",
  );
  writeFileSync(
    file,
    JSON.stringify({
      intercom: {
        enabled: true,
        socketPath,
        deviceName: fixtureDevice,
        fleetConfigPath,
      },
    }),
  );
  await callAsyncMethod(
    getProp(getProp(runtime, "value"), "config"),
    "reconcile",
    host.backgroundContext,
  );
  return (harness: unknown) =>
    pollUntil(() => {
      const registry = callMethod(getProp(harness, "host"), "usableRegistry", token);
      return getProp(getProp(registry, "value"), "externalTransport") !== undefined;
    }, "worker bridge transport");
}

function probes(host: RoamHost, harness: unknown, open: Record<string, unknown>, root: unknown) {
  let sequence = 0;
  const text = (body: string) => host.fauxAssistantMessage([host.fauxText(body)]);
  const call = (name: string, args: object, id: string) =>
    host.fauxAssistantMessage([host.fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
  const ask = async (name: string, args: object, expectedError = false) => {
    const id = `adapter-probe-${++sequence}`;
    const before = (await allConversationEntries(host, root)).length;
    callMethod(
      harness,
      "respond",
      createRoutedResponder((ctx, _options, index) => {
        const user = latestUserText(ctx);
        const last = lastNonSystemMessage(ctx);
        if (last?.["role"] === "toolResult") {
          return text(last["toolName"] === "read" ? messageText(last) : "Acknowledged");
        }
        if (user.includes("CHECK_LOCATION")) {
          return call("read", { path: marker }, `read-${id}`);
        }
        return index === 1 ? call(name, args, id) : text("Acknowledged");
      }),
    );
    const answer = await callAsyncMethod(harness, "ask", id, host.backgroundContext);
    assert.equal(getProp(answer, "status"), "done", JSON.stringify(answer));
    await waitForHarnessQuiet(host, open["durable"], id);
    const entries = (await allConversationEntries(host, root)).slice(before);
    const result = assertRecord(
      findToolResults(entries, name).find((item) => item["toolCallId"] === id),
      id,
    );
    assert.equal(result["isError"], expectedError, messageText(result));
    const reports = entries
      .filter((entry) => entry["kind"] === "fitchmultz.subagents.report")
      .map((entry) => assertRecord(getProp(entry["data"], "drawn"), "report"));
    return {
      value: parseToolResultMessageJson(result, id),
      details: assertRecord(result["details"], "tool details"),
      reports,
    };
  };
  return ask;
}

type Ask = ReturnType<typeof probes>;

function peerIdsOf(value: Record<string, unknown>, expectedDevice: string): string[] {
  assert.equal(value["ok"], true, JSON.stringify(value));
  return assertArray(value["peers"], "list peers")
    .map((item, index) => {
      const peer = assertRecord(item, `list peers[${index}]`);
      assert.equal(peer["device"], expectedDevice, JSON.stringify(peer));
      return assertString(peer["id"], `list peers[${index}].id`);
    })
    .toSorted();
}

function resultRowsOf(value: Record<string, unknown>, label: string): Record<string, unknown>[] {
  return assertArray(value["results"], `${label} results`).map((item, index) =>
    assertRecord(item, `${label} results[${index}]`),
  );
}

function assertSinglePinnedFrame<T extends RecordedWireTarget>(
  frames: readonly T[],
  aliases: readonly string[],
  expectedTarget: string,
  label: string,
): T {
  const matched = frames.filter((frame) => aliases.includes(frame.target));
  assert.equal(matched.length, 1, `${label}: expected 1 wire frame, got ${matched.length}`);
  const [frame] = matched;
  assert.ok(frame !== undefined);
  assert.equal(frame.exact, true, `${label}: must pin resolved peer ID with toId`);
  assertSame(frame.target, expectedTarget, `${label}: expected pinned target ${expectedTarget}`);
  return frame;
}

function assertFreshWireId(
  row: Record<string, unknown>,
  frame: RecordedSend,
  seenIds: Set<string>,
  label: string,
): string {
  const id = assertString(row["id"], `${label} message ID`);
  assert.ok(id.length > 0, `${label}: message ID must be non-empty`);
  assertSame(id, frame.messageId, `${label}: receipt ID must match broker wire message ID`);
  assert.equal(seenIds.has(id), false, `${label}: duplicate broker message ID ${id}`);
  seenIds.add(id);
  return id;
}

async function checkPlacement(ask: Ask, open: Record<string, unknown>, folder: string) {
  for (const name of ["first", "second"]) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, marker), `marker-${name}`);
  }
  symlinkSync(join(folder, "first"), join(folder, "linked"), "dir");
  const missing = await ask(roamTools.delegate, { task: "CHECK_LOCATION", cwd: "missing-folder" });
  assert.equal(missing.reports.length, 1);
  assert.equal(missing.reports[0]?.["outcome"], "failed", JSON.stringify(missing.reports));
  const first = await ask(roamTools.delegate, { task: "CHECK_LOCATION", cwd: "./linked" });
  assert.equal(
    first.reports[0]?.["outcome"],
    "answered",
    `OpenHarness.moveLocation on task-owned child: ${JSON.stringify(first.reports)}`,
  );
  const key = String(first.value["conversationId"]);
  const location = () => getProp(getProp(getProp(open["locations"], "value"), key), "folder");
  assert.equal(location(), realpathSync(join(folder, "first")));
  assert.match(assertString(first.reports[0]["body"], "first marker"), /marker-first/);
  const next = await ask(roamTools.agentRuns, {
    action: "continue",
    runId: first.value["runId"],
    prompt: "CHECK_LOCATION",
    cwd: join(folder, "second"),
  });
  assert.ok(
    next.value["conversationId"] === first.value["conversationId"],
    "continuation changed child",
  );
  assert.equal(location(), realpathSync(join(folder, "second")));
  assert.match(assertString(next.reports[0]?.["body"], "second marker"), /marker-second/);
}

async function checkScalarBridge(ask: Ask, state: BrokerState): Promise<Set<string>> {
  const status = await ask(roamTools.intercom, { action: "status" });
  assert.equal(status.value["externalTransport"], true);
  const delivered = await ask(roamTools.intercom, {
    action: "send",
    to: "peer",
    message: "hello",
    external: true,
  });
  assert.equal(delivered.value["accepted"], true, JSON.stringify(delivered.value));
  assert.equal(delivered.value["delivered"], true, JSON.stringify(delivered.value));
  assert.notEqual(delivered.value["deliveryUnknown"], true);
  const refused = await ask(
    roamTools.intercom,
    { action: "send", to: "peer-offline", message: "hello", external: true },
    true,
  );
  assert.equal(refused.value["accepted"], false, JSON.stringify(refused.value));
  assert.equal(refused.value["reason"], "offline");
  assert.notEqual(refused.value["deliveryUnknown"], true);
  assert.equal(refused.details["status"], "failed");
  assert.equal(state.sent.length, 2);
  const [firstFrame, secondFrame] = state.sent;
  assert.ok(firstFrame !== undefined && secondFrame !== undefined);
  const seenIds = new Set<string>();
  assertFreshWireId(delivered.value, firstFrame, seenIds, "scalar delivered");
  assertFreshWireId(refused.value, secondFrame, seenIds, "scalar refused");

  const scalarLast = await ask(roamTools.intercom, {
    action: "last",
    to: "Editor",
    external: true,
  });
  assert.equal(scalarLast.value["ok"], true, JSON.stringify(scalarLast.value));
  assert.equal(scalarLast.value["text"], "Editor summary.");
  assert.equal(scalarLast.value["entryId"], "entry-peer-1");
  return seenIds;
}

async function checkProjectScopeWithDevice(ask: Ask) {
  const projectLocal = await ask(roamTools.intercom, {
    action: "list",
    external: true,
    scope: "project",
    device: fixtureDevice,
  });
  assertDeepSame(peerIdsOf(projectLocal.value, fixtureDevice), ["peer", "peer-offline"]);

  const allLocal = await ask(roamTools.intercom, {
    action: "list",
    external: true,
    scope: "all",
    device: fixtureDevice,
  });
  const allLocalIds = peerIdsOf(allLocal.value, fixtureDevice);
  assert.ok(allLocalIds.includes("peer"));
  assert.ok(allLocalIds.includes("peer-other"));

  const projectAllDevices = await ask(roamTools.intercom, {
    action: "list",
    external: true,
    scope: "project",
    device: "all",
  });
  assertDeepSame(peerIdsOf(projectAllDevices.value, fixtureDevice), ["peer", "peer-offline"]);
}

async function checkUncertainScalarSend(ask: Ask, state: BrokerState, seenIds: Set<string>) {
  const before = state.sent.length;
  const uncertain = await ask(
    roamTools.intercom,
    { action: "send", to: "peer-drop", message: "uncertain-scalar", external: true },
    true,
  );
  const frames = state.sent.slice(before);
  assert.equal(frames.length, 1, "uncertain scalar send must not auto-retry");
  const [dropFrame] = frames;
  assert.ok(dropFrame !== undefined);
  assert.equal(uncertain.value["deliveryUnknown"], true, JSON.stringify(uncertain.value));
  assert.equal(uncertain.details["status"], "uncertain");
  assertFreshWireId(uncertain.value, dropFrame, seenIds, "uncertain scalar");
}

async function checkMixedBatchSend(ask: Ask, state: BrokerState, seenIds: Set<string>) {
  const before = state.sent.length;
  const mixed = await ask(roamTools.intercom, {
    action: "send",
    to: ["Editor", "peer-offline@test", "missing-peer", "Editor"],
    message: "batch-hello",
    external: true,
  });
  const rows = resultRowsOf(mixed.value, "mixed batch send");
  assertDeepSame(
    rows.map((row) => row["to"]),
    ["Editor", "peer-offline@test", "missing-peer"],
  );
  const [deliveredRow, offlineRow, missingRow] = rows;
  assert.ok(deliveredRow !== undefined && offlineRow !== undefined && missingRow !== undefined);
  assert.equal(deliveredRow["accepted"], true, JSON.stringify(deliveredRow));
  assert.equal(deliveredRow["delivered"], true, JSON.stringify(deliveredRow));
  assert.notEqual(deliveredRow["deliveryUnknown"], true);
  assert.equal(offlineRow["accepted"], false, JSON.stringify(offlineRow));
  assert.equal(offlineRow["delivered"], false, JSON.stringify(offlineRow));
  assert.equal(offlineRow["reason"], "offline");
  assert.notEqual(offlineRow["deliveryUnknown"], true);
  assert.equal(missingRow["accepted"], false, JSON.stringify(missingRow));
  assert.equal(missingRow["delivered"], false, JSON.stringify(missingRow));
  assert.notEqual(missingRow["deliveryUnknown"], true);
  assert.ok(assertString(missingRow["reason"], "missing peer reason").length > 0);

  const frames = state.sent.slice(before);
  const editorFrame = assertSinglePinnedFrame(frames, ["peer", "Editor"], "peer", "batch send");
  const offlineFrame = assertSinglePinnedFrame(
    frames,
    ["peer-offline", "Offline"],
    "peer-offline",
    "batch send offline",
  );
  assertFreshWireId(deliveredRow, editorFrame, seenIds, "batch delivered");
  assertFreshWireId(offlineRow, offlineFrame, seenIds, "batch offline");
}

async function checkUncertainBatchSend(ask: Ask, state: BrokerState, seenIds: Set<string>) {
  const before = state.sent.length;
  const uncertainBatch = await ask(roamTools.intercom, {
    action: "send",
    to: ["peer-other", "peer-batch-drop"],
    message: "batch-uncertain",
    external: true,
  });
  const rows = resultRowsOf(uncertainBatch.value, "uncertain batch send");
  assertDeepSame(
    rows.map((row) => row["to"]),
    ["peer-other", "peer-batch-drop"],
  );
  const [otherRow, dropRow] = rows;
  assert.ok(otherRow !== undefined && dropRow !== undefined);
  assert.equal(otherRow["accepted"], true, JSON.stringify(otherRow));
  assert.equal(otherRow["delivered"], true, JSON.stringify(otherRow));
  assert.notEqual(otherRow["deliveryUnknown"], true);
  assert.equal(dropRow["deliveryUnknown"], true, JSON.stringify(dropRow));
  assert.notEqual(dropRow["accepted"], true);
  assert.notEqual(dropRow["delivered"], true);

  const frames = state.sent.slice(before);
  const otherFrame = assertSinglePinnedFrame(
    frames,
    ["peer-other", "Other"],
    "peer-other",
    "batch send other",
  );
  const dropFrame = assertSinglePinnedFrame(
    frames,
    ["peer-batch-drop", "BatchDrop"],
    "peer-batch-drop",
    "batch send drop",
  );
  assertFreshWireId(otherRow, otherFrame, seenIds, "batch other");
  assertFreshWireId(dropRow, dropFrame, seenIds, "batch drop");
}

async function checkMixedBatchLast(ask: Ask, state: BrokerState) {
  const before = state.lastRequests.length;
  const batchLast = await ask(roamTools.intercom, {
    action: "last",
    to: ["Editor", "peer-offline@test", "missing-peer", "Editor"],
    external: true,
  });
  const rows = resultRowsOf(batchLast.value, "mixed batch last");
  assertDeepSame(
    rows.map((row) => row["to"]),
    ["Editor", "peer-offline@test", "missing-peer"],
  );
  const [editorRow, offlineRow, missingRow] = rows;
  assert.ok(editorRow !== undefined && offlineRow !== undefined && missingRow !== undefined);
  assert.equal(editorRow["ok"], true, JSON.stringify(editorRow));
  assert.equal(editorRow["text"], "Editor summary.");
  assert.equal(editorRow["entryId"], "entry-peer-1");
  assert.equal(offlineRow["ok"], false, JSON.stringify(offlineRow));
  assert.ok(assertString(offlineRow["error"], "offline last error").length > 0);
  assert.equal(missingRow["ok"], false, JSON.stringify(missingRow));
  assert.ok(assertString(missingRow["error"], "missing last error").length > 0);

  const requests = state.lastRequests.slice(before);
  assertSinglePinnedFrame(requests, ["peer", "Editor"], "peer", "batch last");
  assertSinglePinnedFrame(requests, ["peer-offline", "Offline"], "peer-offline", "batch last");
}

async function checkBridge(ask: Ask, state: BrokerState) {
  const seenIds = await checkScalarBridge(ask, state);
  await checkProjectScopeWithDevice(ask);
  await checkUncertainScalarSend(ask, state, seenIds);
  await checkMixedBatchSend(ask, state, seenIds);
  await checkUncertainBatchSend(ask, state, seenIds);
  await checkMixedBatchLast(ask, state);
}

export async function checkRoamAdapters(
  host: RoamHost,
  roamRoot: string,
  targetRoot: string,
  cell: 5 | 6,
): Promise<string> {
  const repoRoot = assertString(process.env["COMPAT_REPO_ROOT"], "COMPAT_REPO_ROOT");
  const configuredBridge = process.env["PI_ROAM_FITCH_BRIDGE_DIR"];
  const explicitBridge = configuredBridge !== undefined && configuredBridge !== "";
  const bridge = explicitBridge
    ? configuredBridge
    : resolve(repoRoot, "../pi-roam-fitch/plugins/fitch-subagents-bridge");
  const hasBridge = existsSync(bridge);
  if (explicitBridge) {
    assert.ok(hasBridge, `PI_ROAM_FITCH_BRIDGE_DIR does not exist: ${bridge}`);
  }
  const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
  const dir = createShortTempDir("ps-ra-");
  try {
    const socket = join(dir, "broker.sock");
    const fleetConfigPath = join(dir, "fleet.json");
    const state: BrokerState = {
      projectFolder: "/workspace",
      unrelatedFolder: join(dir, "unrelated-project"),
      sent: [],
      lastRequests: [],
    };
    await using broker = brokerServer(state);
    const context = host.backgroundContext;
    const plugins = hasBridge ? [targetRoot, bridge] : [targetRoot];
    process.env["PI_INTERCOM_RUNTIME_DIR"] = dir;
    broker.listen(socket);
    await once(broker, "listening");
    const server = await host.testServer(
      { plugins: [...plugins, host.testModelProvider] },
      context,
    );
    try {
      const waitForTransport = hasBridge
        ? await bridgeConfig(host, roamRoot, server, socket, fleetConfigPath)
        : undefined;
      const harness = await host.testHarness(
        server,
        {
          plugins: [...plugins, host.builtInPlugin("tools"), host.builtInPlugin("environments")],
          settings: "agent thing",
        },
        context,
      );
      try {
        const open = assertRecord(
          await callAsyncMethod(harness, "harness", context),
          "open harness",
        );
        const root = await callAsyncMethod(open["durable"], "root", context);
        const location = await callAsyncMethod(
          open,
          "location",
          String(getProp(root, "id")),
          context,
        );
        const folder = assertString(getProp(location, "folder"), "parent folder");
        state.projectFolder = folder;
        const ask = probes(host, harness, open, root);
        if (waitForTransport !== undefined) {
          await waitForTransport(harness);
          await checkBridge(ask, state);
        }
        if (cell === 6) {
          assert.equal(
            typeof open["moveLocation"],
            "function",
            "Fitch Roam must provide OpenHarness.moveLocation",
          );
          await checkPlacement(ask, open, folder);
        } else {
          assert.equal(
            typeof open["moveLocation"],
            "undefined",
            "Official Roam 1.12.0 inherits location",
          );
        }
        assert.deepEqual(getProp(server, "errors"), []);
        assert.deepEqual(getProp(harness, "errors"), []);
        return [
          waitForTransport === undefined
            ? "bridge not installed"
            : "broker scalar/uncertain, project+device list, mixed batch send/last",
          cell === 6 ? "symlink, continuation, missing cwd" : "inherit only",
        ].join("; ");
      } finally {
        await callAsyncMethod(harness, "close", context);
      }
    } finally {
      await callAsyncMethod(server, "close", context);
    }
  } finally {
    try {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
      }
    } finally {
      removeTempDir(dir);
    }
  }
}
