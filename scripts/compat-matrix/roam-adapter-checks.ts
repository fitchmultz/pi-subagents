import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { roamTools } from "../../src/durable/peer-contract.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  assertFunction,
  assertNumber,
  assertRecord,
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

function brokerServer(sent: string[]) {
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
            });
          } else if (msg["type"] === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg["requestId"],
              sessions: [{ id: "peer", name: "Editor", cwd: "/workspace", model: "faux" }],
            });
          } else if (msg["type"] === "send") {
            const messageId = assertString(getProp(msg["message"], "id"), "broker message ID");
            sent.push(messageId);
            writeMessage(
              socket,
              sent.length === 1
                ? { type: "delivered", messageId }
                : { type: "delivery_failed", messageId, reason: "offline" },
            );
          }
        },
        (error) => socket.destroy(error),
      ),
    );
  });
}

async function bridgeConfig(host: RoamHost, roamRoot: string, server: unknown, socketPath: string) {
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
  const file = join(
    assertString(getProp(server, "dataDir"), "server.dataDir"),
    "fitchmultz.subagents.bridge.json",
  );
  writeFileSync(
    file,
    JSON.stringify({ intercom: { enabled: true, socketPath, deviceName: "test" } }),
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
    const toolEntry = entries.find(
      (entry) => Array.isArray(entry["model"]) && entry["model"].includes(result),
    );
    const reports = entries
      .filter((entry) => entry["kind"] === "fitchmultz.subagents.report")
      .map((entry) => assertRecord(getProp(entry["data"], "drawn"), "report"));
    return {
      value: parseToolResultMessageJson(result, id),
      taskId: assertNumber(toolEntry?.["byTaskId"], "Durable tool task"),
      details: assertRecord(result["details"], "tool details"),
      reports,
    };
  };
  return ask;
}

type Ask = ReturnType<typeof probes>;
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

async function checkBridge(ask: Ask, sent: string[]) {
  const status = await ask(roamTools.intercom, { action: "status" });
  assert.equal(status.value["externalTransport"], true);
  const send = { action: "send", to: "peer", message: "hello", external: true };
  const delivered = await ask(roamTools.intercom, send);
  assert.equal(delivered.value["delivered"], true, JSON.stringify(delivered.value));
  const refused = await ask(roamTools.intercom, send, true);
  assert.equal(refused.value["accepted"], false);
  assert.equal(refused.value["reason"], "offline");
  assert.equal(refused.details["status"], "failed");
  const conversation = assertNumber(status.value["conversationId"], "conversation");
  assert.equal(sent.length, 2);
  assert.equal(sent[0], `durable-op-${conversation}-${delivered.taskId}`);
  assert.equal(sent[1], `durable-op-${conversation}-${refused.taskId}`);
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
    const sent: string[] = [];
    await using broker = brokerServer(sent);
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
        ? await bridgeConfig(host, roamRoot, server, socket)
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
        const ask = probes(host, harness, open, root);
        if (waitForTransport !== undefined) {
          await waitForTransport(harness);
          await checkBridge(ask, sent);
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
          waitForTransport === undefined ? "bridge not installed" : "broker delivery/refusal",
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
