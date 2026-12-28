import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import type { RoamOverseerHost } from "./roam-overseer-check.ts";

const marker = "placement.txt";
const diffFile = "review.txt";
const excerpt = "incomplete child edit";
const finding = "The child left an incomplete edit.";

function brokerServer(sent: string[]) {
  return createServer((socket) => {
    socket.on(
      "data",
      createMessageReader(
        (frame) => {
          const msg = assertRecord(frame, "broker request");
          if (msg.type === "register") {
            writeMessage(socket, {
              type: "registered",
              sessionId: "roam-test",
              brokerVersion: "2.4.0",
              lastMessages: true,
            });
          } else if (msg.type === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg.requestId,
              sessions: [{ id: "peer", name: "Editor", cwd: "/workspace", model: "faux" }],
            });
          } else if (msg.type === "send") {
            const messageId = assertString(getProp(msg.message, "id"), "broker message ID");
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

async function bridgeConfig(
  host: RoamOverseerHost,
  roamRoot: string,
  server: unknown,
  socketPath: string,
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
  const file = join(
    assertString(getProp(server, "dataDir"), "server.dataDir"),
    "fitchmultz.subagents.bridge.json",
  );
  return async (toolErrorStreak: number | false, harness?: unknown) => {
    writeFileSync(
      file,
      JSON.stringify({
        intercom: { enabled: true, socketPath, deviceName: "test" },
        overseer: {
          enabled: true,
          mode: "pause",
          model: "auto",
          toolErrorStreak,
          reviewDiffs: true,
          reviewShell: true,
          reviewDelegation: true,
          reviewIntercom: true,
        },
      }),
    );
    await callAsyncMethod(
      getProp(getProp(runtime, "value"), "config"),
      "reconcile",
      host.backgroundContext,
    );
    if (harness !== undefined) {
      await pollUntil(() => {
        const registry = callMethod(getProp(harness, "host"), "usableRegistry", token);
        return getProp(getProp(registry, "value"), "toolErrorStreak") === toolErrorStreak;
      }, `worker bridge config: ${toolErrorStreak}`);
    }
  };
}

function probes(
  host: RoamOverseerHost,
  harness: unknown,
  open: Record<string, unknown>,
  root: unknown,
) {
  let sequence = 0;
  const text = (body: string) => host.fauxAssistantMessage([host.fauxText(body)]);
  const call = (name: string, args: object, id: string) =>
    host.fauxAssistantMessage([host.fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
  const ask = async (name: string, args: object, expectedError = false) => {
    const id = `adapter-probe-${++sequence}`;
    const before = (await allConversationEntries(host, root)).length;
    let reviewed = false;
    callMethod(
      harness,
      "respond",
      createRoutedResponder((ctx, _options, index) => {
        const user = latestUserText(ctx);
        const last = lastNonSystemMessage(ctx);
        if (user.includes("## Unified diff")) {
          if (!reviewed && user.includes(excerpt)) {
            reviewed = true;
            return text(
              JSON.stringify({
                action: "flag",
                findings: [{ kind: "bug", file: diffFile, excerpt, blocking: true, why: finding }],
              }),
            );
          }
          return text('{"action":"ok","findings":[]}');
        }
        if (last?.role === "toolResult") {
          return text(last.toolName === "read" ? messageText(last) : "Acknowledged");
        }
        const fence = /runId (\d+), checkpointId (\d+)/.exec(user);
        if (fence !== null) {
          return call(
            roamTools.agentRuns,
            { action: "continue", runId: Number(fence[1]), checkpointId: Number(fence[2]) },
            `approve-${id}`,
          );
        }
        if (user.includes("CHECK_LOCATION")) {
          return call("read", { path: marker }, `read-${id}`);
        }
        if (user.includes("CHECK_ERROR_STREAK")) {
          return call("read", { path: "not-present.txt" }, `missing-${id}`);
        }
        if (user.includes("CHECK_DIFF")) {
          return call("write", { path: diffFile, content: excerpt }, `write-${id}`);
        }
        return index === 1 ? call(name, args, id) : text("Acknowledged");
      }),
    );
    const answer = await callAsyncMethod(harness, "ask", id, host.backgroundContext);
    assert.equal(getProp(answer, "status"), "done", JSON.stringify(answer));
    await waitForHarnessQuiet(host, open.durable, id);
    const entries = (await allConversationEntries(host, root)).slice(before);
    const result = assertRecord(
      findToolResults(entries, name).find((item) => item.toolCallId === id),
      id,
    );
    assert.equal(result.isError, expectedError, messageText(result));
    const toolEntry = entries.find(
      (entry) => Array.isArray(entry.model) && entry.model.includes(result),
    );
    const drawn = (kind: string) =>
      entries
        .filter((entry) => entry.kind === `fitchmultz.subagents.${kind}`)
        .map((entry) => assertRecord(getProp(entry.data, "drawn"), kind));
    return {
      value: parseToolResultMessageJson(result, id),
      taskId: assertNumber(toolEntry?.byTaskId, "Durable tool task"),
      details: assertRecord(result.details, "tool details"),
      reports: drawn("report"),
      checkpoints: drawn("checkpoint"),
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
  assert.equal(missing.reports[0]?.outcome, "failed", JSON.stringify(missing.reports));
  const first = await ask(roamTools.delegate, { task: "CHECK_LOCATION", cwd: "./linked" });
  assert.equal(
    first.reports[0]?.outcome,
    "answered",
    `OpenHarness.moveLocation on task-owned child: ${JSON.stringify(first.reports)}`,
  );
  const key = String(first.value.conversationId);
  const location = () => getProp(getProp(getProp(open.locations, "value"), key), "folder");
  assert.equal(location(), realpathSync(join(folder, "first")));
  assert.match(assertString(first.reports[0].body, "first marker"), /marker-first/);
  const next = await ask(roamTools.agentRuns, {
    action: "continue",
    runId: first.value.runId,
    prompt: "CHECK_LOCATION",
    cwd: join(folder, "second"),
  });
  assert.ok(next.value.conversationId === first.value.conversationId, "continuation changed child");
  assert.equal(location(), realpathSync(join(folder, "second")));
  assert.match(assertString(next.reports[0]?.body, "second marker"), /marker-second/);
}

async function checkBridge(
  ask: Ask,
  sent: string[],
  reload: Awaited<ReturnType<typeof bridgeConfig>>,
  harness: unknown,
  folder: string,
) {
  await reload(false, harness);
  const status = await ask(roamTools.intercom, { action: "status" });
  assert.equal(status.value.externalTransport, true);
  const send = { action: "send", to: "peer", message: "hello", external: true };
  const delivered = await ask(roamTools.intercom, send);
  assert.equal(delivered.value.delivered, true, JSON.stringify(delivered.value));
  const refused = await ask(roamTools.intercom, send, true);
  assert.equal(refused.value.accepted, false);
  assert.equal(refused.value.reason, "offline");
  assert.equal(refused.details.status, "failed");
  const conversation = assertNumber(status.value.conversationId, "conversation");
  assert.equal(sent.length, 2);
  assert.equal(sent[0], `durable-op-${conversation}-${delivered.taskId}`);
  assert.equal(sent[1], `durable-op-${conversation}-${refused.taskId}`);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: folder });
  const diff = await ask(roamTools.delegate, { task: "CHECK_DIFF" });
  assert.equal(diff.checkpoints.length, 1, JSON.stringify(diff));
  assert.ok(assertString(diff.checkpoints[0]?.reason, "review").includes(finding));
  assert.equal(diff.reports[0]?.outcome, "answered");
  for (const threshold of [1, false] as const) {
    await reload(threshold, harness);
    const errors = await ask(roamTools.delegate, { task: "CHECK_ERROR_STREAK" });
    assert.equal(errors.reports[0]?.outcome, "answered");
    assert.match(assertString(errors.reports[0].body, "read error"), /not-present\.txt/);
    assert.deepEqual(
      errors.checkpoints.map((entry) => entry.reason),
      threshold === false ? [] : ["1 consecutive turns reported tool errors."],
    );
  }
}

export async function checkRoamAdapters(
  host: RoamOverseerHost,
  roamRoot: string,
  targetRoot: string,
  cell: 5 | 6,
): Promise<string> {
  const repoRoot = assertString(process.env.COMPAT_REPO_ROOT, "COMPAT_REPO_ROOT");
  const bridge =
    process.env.PI_ROAM_FITCH_BRIDGE_DIR ??
    resolve(repoRoot, "../pi-roam-fitch/plugins/fitch-subagents-bridge");
  const hasBridge = existsSync(bridge);
  const dir = createShortTempDir("ps-ra-");
  const socket = join(dir, "broker.sock");
  const sent: string[] = [];
  const broker = brokerServer(sent);
  const context = host.backgroundContext;
  const plugins = hasBridge ? [targetRoot, bridge] : [targetRoot];
  const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PI_INTERCOM_RUNTIME_DIR = dir;
  try {
    broker.listen(socket);
    await once(broker, "listening");
    const server = await host.testServer(
      { plugins: [...plugins, host.testModelProvider] },
      context,
    );
    try {
      const reload = hasBridge ? await bridgeConfig(host, roamRoot, server, socket) : undefined;
      await reload?.(false);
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
        const root = await callAsyncMethod(open.durable, "root", context);
        const location = await callAsyncMethod(
          open,
          "location",
          String(getProp(root, "id")),
          context,
        );
        const folder = assertString(getProp(location, "folder"), "parent folder");
        const ask = probes(host, harness, open, root);
        if (reload !== undefined) {
          await checkBridge(ask, sent, reload, harness, folder);
        }
        if (cell === 6) {
          assert.equal(
            typeof open.moveLocation,
            "function",
            "Fitch Roam must provide OpenHarness.moveLocation",
          );
          await checkPlacement(ask, open, folder);
        } else {
          assert.equal(
            typeof open.moveLocation,
            "undefined",
            "Official Roam 1.12.0 inherits location",
          );
        }
        assert.deepEqual(getProp(server, "errors"), []);
        assert.deepEqual(getProp(harness, "errors"), []);
        return [
          reload === undefined
            ? "bridge not installed"
            : "broker delivery/refusal, diff review, and live streak reload",
          cell === 6 ? "symlink, continuation, missing cwd" : "inherit only",
        ].join("; ");
      } finally {
        await callAsyncMethod(harness, "close", context);
      }
    } finally {
      await callAsyncMethod(server, "close", context);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PI_INTERCOM_RUNTIME_DIR;
    } else {
      process.env.PI_INTERCOM_RUNTIME_DIR = previous;
    }
    await broker[Symbol.asyncDispose]();
    removeTempDir(dir);
  }
}
