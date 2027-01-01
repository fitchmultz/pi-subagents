import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { promisify } from "node:util";
import { delegateSchema, runsSchema } from "../../src/agent/tool-schemas.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import {
  agyConversationIndexPath,
  agyPeerId,
  prepareAgyControlSocketPath,
} from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { intercomConfigPath } from "../../src/pi-intercom/config.ts";
import { intercomSchema } from "../../src/pi-intercom/tool-schemas.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, record, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import {
  agyMeta,
  installFakeAgentApiWake,
  isolatedAgent,
  mcpText,
  readJsonLines,
  replyArguments,
  repoRoot,
  runAgyHook,
  startAgyMcp,
  waitFor,
  type McpClient,
} from "../support/external-harness-fixtures.ts";

const execFileAsync = promisify(execFile);

async function checkReplyRoute(
  mcp: McpClient,
  conversationId: string,
  sender: IntercomClient,
  delivered: string,
  expectedAddress: string,
) {
  const reply = replyArguments(delivered);
  const send = (args: Readonly<Record<string, unknown>>) =>
    mcp.tool("intercom", args, agyMeta(conversationId));
  const id = text(sender.sessionId);
  const replies: Message[] = [];
  sender.on("message", (_from: SessionInfo, message: Message) => {
    replies.push(message);
  });
  sender.updatePresence({ name: "renamed-coordinator" });
  await waitFor(async () =>
    (await sender.listSessions()).find(
      (peer) => peer.id === id && peer.name === "renamed-coordinator",
    ),
  );
  const sent = await send({ ...reply, message: "Token rotation looks good." });
  assert.ok(mcpText(sent).includes(`Message sent to ${expectedAddress}`), mcpText(sent));
  assert.doesNotMatch(mcpText(sent), /Recipient:/u);
  const received = await waitFor(() => replies[0]);
  assert.equal(received.content.text, "Token rotation looks good.");

  // The conversation retains the printed call even after agy retires its idle peer.
  const cwd = text(process.env["HOME"]);
  const peerId = agyPeerId(conversationId);
  await runAgyHook({ hookEventName: "Stop", conversationId, terminationReason: "NO_TOOL_CALL" });
  await runAgyHook({ hookEventName: "SessionStart", conversationId: "conv-other", cwd });
  await waitFor(async () =>
    (await sender.listSessions()).some((peer) => peer.id === peerId) ? undefined : true,
  );
  await runAgyHook({ hookEventName: "SessionStart", conversationId, cwd });
  await waitFor(async () => (await sender.listSessions()).find((peer) => peer.id === peerId));

  // Once the sender leaves, even a session named exactly like its ID must not get the reply.
  await sender.disconnect();
  await sender.connect({ name: id, cwd, model: "fixture" }, "replacement");
  await waitFor(async () =>
    (await sender.listSessions()).some((peer) => peer.id === id) ? undefined : true,
  );
  const missing = await send({ ...reply, message: "Original sender only." });
  await sender.listSessions();
  assert.equal(replies.length, 1);
  assert.deepEqual(reply, { action: "send", to: expectedAddress, exact: true, message: "..." });
  assert.equal(record(missing["result"])["isError"], true, mcpText(missing));
  assert.match(
    mcpText(missing),
    expectedAddress.includes("@")
      ? /original peer .* no longer connected/
      : /was not sent: connected session not found\./,
  );

  const ordinary = await send({ action: "send", to: expectedAddress, message: "By name." });
  assert.ok(mcpText(ordinary).includes(`Message sent to ${expectedAddress}`), mcpText(ordinary));
  assert.equal((await waitFor(() => replies[1])).content.text, "By name.");
  const recipient = `replacement${expectedAddress.slice(id.length)}`;
  assert.ok(mcpText(ordinary).endsWith(`\nRecipient: ${recipient}`), mcpText(ordinary));

  const batch = await send({
    action: "send",
    to: [expectedAddress, recipient],
    message: "By alias and exact ID.",
  });
  assert.ok(mcpText(batch).endsWith(`\nRecipient: ${recipient}`), mcpText(batch));
  assert.equal((await waitFor(() => replies[2])).content.text, "By alias and exact ID.");
  await sender.listSessions();
  assert.equal(replies.length, 3);
}

function assertMcpToolsList(toolsList: Readonly<Record<string, unknown>>): void {
  const tools = record(toolsList["result"])["tools"];
  assert.ok(Array.isArray(tools) && tools.length === 3);
  const byName = new Map(
    tools.map((entry) => {
      const parsed = record(entry);
      return [text(parsed["name"]), parsed] as const;
    }),
  );
  const intercomWire = record(record(byName.get("intercom"))["inputSchema"]);
  const intercomProps = record(intercomWire["properties"]);
  assert.deepEqual(
    Object.keys(intercomProps).sort(),
    Object.keys(intercomSchema.properties).sort(),
  );
  assert.deepEqual(intercomWire["required"], intercomSchema.required);
  assert.equal(intercomWire["additionalProperties"], false);
  assert.equal(
    record(intercomProps["offset"])["minimum"],
    record(intercomSchema.properties.offset)["minimum"],
  );
  assert.equal(
    record(intercomProps["limit"])["minimum"],
    record(intercomSchema.properties.limit)["minimum"],
  );
  assert.equal(
    record(intercomProps["limit"])["maximum"],
    record(intercomSchema.properties.limit)["maximum"],
  );

  const delegateWire = record(record(byName.get("delegate"))["inputSchema"]);
  assert.deepEqual(
    Object.keys(record(delegateWire["properties"])).sort(),
    Object.keys(delegateSchema.properties)
      .filter((key) => key !== "forkEntryId")
      .sort(),
  );
  assert.deepEqual(delegateWire["required"], delegateSchema.required);
  assert.equal(delegateWire["additionalProperties"], false);

  const runsWire = record(record(byName.get("agent_runs"))["inputSchema"]);
  const runsProps = record(runsWire["properties"]);
  assert.deepEqual(
    Object.keys(runsProps).sort(),
    Object.keys(runsSchema.properties)
      .filter((key) => key !== "ids")
      .sort(),
  );
  assert.deepEqual(record(runsProps["action"])["enum"], ["list", "inspect", "continue", "stop"]);
  const runIdHint = "Run UUID or unique 8+ hex prefix from list; never the display name.";
  assert.equal(record(runsSchema.properties.id)["description"], runIdHint);
  assert.equal(record(runsProps["id"])["description"], runIdHint);
  assert.deepEqual(runsWire["required"], runsSchema.required);
  assert.equal(runsWire["additionalProperties"], false);
}

function mockFallbackClock(t: TestContext): void {
  syncBuiltinESMExports();
  deferCleanup(t, () => {
    // Restore real timers before publishing built-in exports, even on early failure.
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
}

nodeTest("agy commands run through a symlinked package but stay inert on import", (t) => {
  const cwd = isolatedAgent(t, "agy-agent-");
  fs.symlinkSync(repoRoot, path.join(cwd, "pi-subagents"), "junction");
  const hook = "./pi-subagents/src/pi-intercom/agy/hook-cli.ts";
  const server = "./pi-subagents/src/pi-intercom/agy/mcp-server.ts";
  const run = (args: string[], input: string) =>
    execFileSync(process.execPath, args, { cwd, input, encoding: "utf8", timeout: 10_000 });

  const payload = JSON.stringify({ hookEventName: "PreToolUse" });
  assert.deepEqual(json(run([hook], payload)), { decision: "allow" });
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  assert.deepEqual(json(run([server], `${ping}\n`)), { jsonrpc: "2.0", id: 1, result: {} });
  const imports = `import "${hook}"; import "${server}"; process.stdout.write("imported");`;
  assert.equal(run(["--input-type=module", "--eval", imports], payload), "imported");
});

nodeTest("agy replies to the exact native sender after a cross-device relay exits", async (t) => {
  const cwd = isolatedAgent(t, "agy-agent-");
  mkdirSync(path.dirname(intercomConfigPath()), { recursive: true });
  writeFileSync(intercomConfigPath(), JSON.stringify({ device: "laptop", otherDevices: ["desk"] }));
  // Loop SSH back to the real command on this fixture's private broker.
  writeFileSync(
    path.join(cwd, "ssh"),
    `#!/bin/sh\necho\nexec '${process.execPath}' src/pi-intercom/remote-cli.ts\n`,
    { mode: 0o755 },
  );
  const mcp = await startAgyMcp(t, {
    PATH: `${cwd}${path.delimiter}${text(process.env["PATH"])}`,
  });
  const conversationId = "conv-cross-device";
  await runAgyHook({ hookEventName: "SessionStart", conversationId, cwd });
  const sender = new IntercomClient();
  deferCleanup(t, () => sender.disconnect());
  await sender.connect({ name: "pi-coordinator", cwd, model: "fixture" }, "pi-coord-11112222");

  const child = execFileAsync(process.execPath, ["src/pi-intercom/remote-cli.ts"]);
  child.child.stdin?.end(
    JSON.stringify({
      version: 1,
      command: "send",
      origin: "desk",
      device: "laptop",
      from: { id: "pi-coord-11112222", name: "pi-coordinator", cwd },
      to: agyPeerId(conversationId),
      timeoutMs: 5000,
      nativeSender: true,
      message: { text: "Native cross-device send", messageId: "native-cross-device-send" },
    }),
  );
  const { stdout } = await child;
  assert.equal(record(record(json(stdout))["receipt"])["accepted"], true);

  const delivered = await waitFor(async () => {
    const response = await runAgyHook({
      hookEventName: "Stop",
      conversationId,
      terminationReason: "NO_TOOL_CALL",
    });
    return response["decision"] === "continue" ? text(response["reason"]) : undefined;
  });
  assert.match(delivered, /Native cross-device send/u);
  assert.ok(
    delivered.includes(`**Intercom message from pi-coordinator@desk** (cwd: ${cwd})`),
    delivered,
  );
  await checkReplyRoute(mcp, conversationId, sender, delivered, "pi-coord-11112222@desk");
});

nodeTest("MCP send and last select literal IDs that differ only in case", async (t) => {
  isolatedAgent(t, "agy-agent-");
  const mcp = await startAgyMcp(t);
  const convId = "case-mcp-conversation";
  const cwd = text(process.env["HOME"]);
  await runAgyHook({ hookEventName: "SessionStart", conversationId: convId, cwd });
  const upper = new IntercomClient();
  const lower = new IntercomClient();
  for (const client of [upper, lower]) {
    deferCleanup(t, () => client.disconnect());
  }
  await upper.connect({ cwd, model: "fixture" }, "CasePeer-ID");
  await lower.connect({ cwd, model: "fixture" }, "casepeer-id");
  lower.on("last_request", ({ requestId }: { requestId: string }) => {
    lower.respondLast(requestId, {
      session: { id: "casepeer-id", cwd, model: "fixture" },
      entryId: "case-entry",
      text: "lowercase history",
      offset: 0,
      totalLength: 17,
    });
  });
  const received: string[] = [];
  upper.on("message", (_from: SessionInfo, message: Message) => {
    received.push(message.content.text);
  });
  const meta = agyMeta(convId);
  const send = await mcp.tool(
    "intercom",
    { action: "send", to: "CasePeer-ID", message: "upper peer message" },
    meta,
  );
  const last = await mcp.tool("intercom", { action: "last", to: "casepeer-id" }, meta);
  assert.match(mcpText(send), /^Message sent to CasePeer-ID\b/u);
  assert.match(mcpText(last), /lowercase history/u);
  const pinned = await mcp.tool(
    "intercom",
    { action: "last", to: [" casepeer-id ", "casepeer-id"], entryId: "case-entry" },
    meta,
  );
  assert.match(mcpText(pinned), /lowercase history/u);
  const ambiguousPin = await mcp.tool(
    "intercom",
    { action: "last", to: ["casepeer-id", "CasePeer-ID"], entryId: "case-entry" },
    meta,
  );
  assert.equal(record(ambiguousPin["result"])["isError"], true);
  assert.match(mcpText(ambiguousPin), /entryId.*belongs to one session/u);
  await upper.listSessions();
  assert.deepEqual(received, ["upper peer message"]);
});

nodeTest(
  "agy MCP bridge supports bidirectional Intercom messaging, wake via agentapi, last, title sync, and clean exit",
  async (t) => {
    isolatedAgent(t, "agy-agent-");
    const workspace = mkdtempSync(path.join(text(process.env["HOME"]), "agy-ws-"));
    deferCleanup(t, () => removeTempDir(workspace));

    const mcp = await startAgyMcp(t);
    assertMcpToolsList(await mcp.call("tools/list"));

    const convId = "conv-main-11112222";
    const peerId = agyPeerId(convId);
    const meta = agyMeta(convId);
    const transcriptPath = path.join(workspace, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Final agy analysis from transcript.",
      })}\n`,
    );

    assert.deepEqual(
      await runAgyHook({
        hookEventName: "SessionStart",
        conversationId: convId,
        cwd: workspace,
        transcriptPath,
        modelName: "Gemini 4 Neon (Low)",
      }),
      {},
    );

    const piPeer = new IntercomClient();
    piPeer.on("error", () => {
      // Disconnects are handled in test teardown.
    });
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      { name: "pi-coordinator", cwd: workspace, model: "gpt-6.2", status: "idle" },
      "pi-coord-11112222",
    );

    const agySession = await waitFor(async () =>
      (await piPeer.listSessions()).find((session) => session.id === peerId),
    );
    assert.equal(agySession.model, "agy (Gemini 4 Neon (Low))");
    assert.equal(agySession.cwd, workspace);

    // Title sync updates peer name, claim updates workingOn, and zero-turn last reads transcript.
    await runAgyHook(
      { conversation_id: convId, conversation_title: "Auth Reviewer", cwd: workspace },
      "title",
    );
    await waitFor(async () => {
      const found = (await piPeer.listSessions()).find((s) => s.id === peerId);
      return found?.name === "Auth Reviewer" ? found : undefined;
    });
    assert.match(
      mcpText(
        await mcp.tool("intercom", { action: "claim", message: "Reviewing OAuth flow" }, meta),
      ),
      /Updated workingOn claim: Reviewing OAuth flow/,
    );
    const listText = mcpText(await mcp.tool("intercom", { action: "list" }, meta));
    assert.match(listText, /pi-coordinator/);
    assert.match(listText, /working_on:Reviewing OAuth flow/);

    const lastResp = await piPeer.last(peerId);
    assert.ok(!("error" in lastResp));
    assert.equal(lastResp.entryId, "step-3");
    assert.equal(lastResp.text, "Final agy analysis from transcript.");

    // Active Stop delivery and forwarded message framing.
    assert.equal((await piPeer.send(peerId, { text: "Queued while active" })).accepted, true);
    const stopResp = await waitFor(async () => {
      const resp = await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      });
      return resp["decision"] === "continue" ? resp : undefined;
    });
    assert.match(text(stopResp["reason"]), /Queued while active/);

    const forwarder = new IntercomClient();
    deferCleanup(t, () => forwarder.disconnect());
    await forwarder.connect(
      { name: "pr-review@desk", cwd: workspace, model: "remote-cli" },
      "forward-command",
    );
    for (const [returnAddress, hint] of [
      [undefined, "no Intercom reply address"],
      [
        "grok-bot-fitch-os",
        "Reply via intercom send to `grok-bot-fitch-os` (if needed; no acknowledgements)",
      ],
    ] as const) {
      const notice = returnAddress === undefined ? "One-way review notice" : "Replyable review";
      assert.equal((await forwarder.send(peerId, { text: notice, returnAddress })).accepted, true);
      const forwarded = await waitFor(async () => {
        const response = await runAgyHook({
          hookEventName: "Stop",
          conversationId: convId,
          terminationReason: "NO_TOOL_CALL",
        });
        return response["decision"] === "continue" ? text(response["reason"]) : undefined;
      });
      assert.ok(
        forwarded.includes(`**📨 Forwarded by pr-review@desk** · ${hint}\n\n${notice}`),
        forwarded,
      );
      assert.doesNotMatch(forwarded, /To reply, call|intercom\(|forward-command/);
    }

    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );

    // Idle send without wake credentials queues for PreInvocation.
    assert.equal(
      (await piPeer.send(peerId, { text: "Queued while idle without wake credentials" })).accepted,
      true,
    );
    const drainedOnResume = await waitFor(async () => {
      const response = await runAgyHook({ hookEventName: "PreInvocation", conversationId: convId });
      const steps = response["injectSteps"];
      if (!Array.isArray(steps) || steps.length === 0) {
        return;
      }
      return text(record(record(steps[0])["systemMessage"])["systemMessage"]);
    });
    assert.match(drainedOnResume, /Queued while idle without wake credentials/);
    assert.deepEqual(replyArguments(drainedOnResume), {
      action: "send",
      to: "pi-coord-11112222",
      exact: true,
      message: "...",
    });
    assert.doesNotMatch(drainedOnResume, /"action":"reply"/);

    await runAgyHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });

    // Idle wake via agentapi and exact reply routing.
    const { wakeLog, wakePath } = installFakeAgentApiWake(workspace, convId);
    assert.equal((await piPeer.send(peerId, { text: "Check token rotation?" })).accepted, true);

    const wakeCall = await waitFor(() => readJsonLines(wakeLog)[0]);
    assert.equal(wakeCall["ls"], "localhost:54321");
    assert.equal(wakeCall["csrf"], "secret-csrf-token");
    const argv = wakeCall["argv"];
    assert.ok(Array.isArray(argv));
    assert.equal(argv[0], "agentapi");
    assert.equal(argv[1], "send-message");
    assert.equal(argv[3], convId);
    assert.match(text(argv[4]), /Check token rotation\?/);
    assert.doesNotMatch(text(argv[4]), /"action":"reply"/);
    await checkReplyRoute(mcp, convId, piPeer, text(argv[4]), "pi-coord-11112222");

    // Removed actions, malformed attachments, and subagent tool calls are rejected.
    for (const invalidArgs of [
      { action: "ask", to: "pi-coordinator", message: "retired" },
      { action: "reply", message: "retired" },
      { action: "pending" },
      {
        action: "send",
        to: "pi-coordinator",
        message: "hi",
        attachments: [{ type: "bogus", name: "a.txt", content: "x" }],
      },
    ]) {
      const resp = await mcp.tool("intercom", invalidArgs, meta);
      assert.equal(record(resp["result"])["isError"], true);
      assert.match(mcpText(resp), /Invalid intercom tool arguments/);
    }

    for (const [toolName, toolArgs] of [
      ["intercom", { action: "list" }],
      ["delegate", { prompt: "Subagent forbidden" }],
      ["agent_runs", { action: "list" }],
    ] as const) {
      const subagentResp = await mcp.tool(toolName, toolArgs, agyMeta("conv-sub-99998888", convId));
      assert.equal(record(subagentResp["result"])["isError"], true);
      assert.match(mcpText(subagentResp), /only to main agy sessions/);
    }

    // Closing MCP server unregisters agy, removes its socket, and preserves shell-owned wake file.
    await mcp.close();
    await waitFor(async () =>
      (await piPeer.listSessions()).some((session) => session.id === peerId) ? undefined : true,
    );
    assert.equal(existsSync(agyControlSocketPath(process.pid)), false);
    assert.equal(existsSync(wakePath), true);
  },
);

nodeTest(
  "agy preserves queued messages across USER_CANCELED Stop on a non-active conversation and classifies hook rootConversationId",
  async (t) => {
    const cwd = isolatedAgent(t, "agy-agent-");
    const mcp = await startAgyMcp(t);
    const convA = "conv-cancel-queue-aaaa";
    const convB = "conv-cancel-queue-bbbb";
    const peerA = agyPeerId(convA);

    await runAgyHook({
      hookEventName: "SessionStart",
      conversationId: convA,
      rootConversationId: convA,
      cwd,
    });
    await waitFor(() => (existsSync(agyConversationIndexPath(convA)) ? true : undefined));

    // Subagent SessionStart with rootConversationId !== conversationId is ignored; explicit main is accepted.
    const subConv = "conv-root-sub-2222";
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "SessionStart",
        conversationId: subConv,
        rootConversationId: convA,
        cwd,
      }),
      {},
    );
    assert.equal(existsSync(agyConversationIndexPath(subConv)), false);
    await runAgyHook({
      hookEventName: "SessionStart",
      conversationId: subConv,
      rootConversationId: subConv,
      cwd,
    });
    await waitFor(() => (existsSync(agyConversationIndexPath(subConv)) ? true : undefined));

    const piPeer = new IntercomClient();
    piPeer.on("error", () => {
      // Disconnects are handled in test teardown.
    });
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      { name: "pi-sender", cwd, model: "gpt-6.2", status: "idle" },
      "pi-sender-cancel",
    );
    await waitFor(async () => (await piPeer.listSessions()).find((s) => s.id === peerA));

    await runAgyHook({ hookEventName: "SessionStart", conversationId: convB, cwd });
    assert.equal(
      (await piPeer.send(peerA, { text: "Queued before USER_CANCELED" })).accepted,
      true,
    );
    await waitFor(async () => {
      const resp = await mcp.tool("intercom", { action: "status" }, agyMeta(convA));
      return mcpText(resp).includes("Queued inbound messages: 1") ? true : undefined;
    });

    // USER_CANCELED Stop skips draining and must NOT retire convA while queued messages remain.
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convA,
        terminationReason: "USER_CANCELED",
      }),
      {},
    );
    assert.equal(existsSync(agyConversationIndexPath(convA)), true);

    const preResp = await runAgyHook({ hookEventName: "PreInvocation", conversationId: convA });
    const steps = preResp["injectSteps"];
    assert.ok(Array.isArray(steps) && steps.length > 0, JSON.stringify(preResp));
    assert.match(
      text(record(record(steps[0])["systemMessage"])["systemMessage"]),
      /Queued before USER_CANCELED/,
    );

    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convA,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );
    assert.equal(existsSync(agyConversationIndexPath(convA)), false);
  },
);

nodeTest(
  "AgyBridgeHub preserves a live socket, reclaims it without watch events, and only unlinks its own inode",
  async (t) => {
    isolatedAgent(t, "agy-agent-");
    const sharedLsPid = process.pid + 100_000;
    const socketPath = agyControlSocketPath(sharedLsPid);
    const hubA = new AgyBridgeHub(sharedLsPid);
    const hubB = new AgyBridgeHub(sharedLsPid);
    deferCleanup(t, async () => {
      await hubB.close();
      await hubA.close();
    });

    assert.equal(await hubA.start(), socketPath);

    // Simulate an unavailable watch at the path probe shared by both backends.
    const stat = fs.statSync;
    const directory = path.dirname(socketPath);
    const probe = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
      if (args[0] === directory) {
        throw Object.assign(new Error("Directory watch path unavailable"), { code: "EIO" });
      }
      return stat(...args);
    });
    mockFallbackClock(t);

    assert.equal(await hubB.start(), null);
    assert.equal(hubB.controlSocketPath, null);

    assert.equal(existsSync(socketPath), true);
    const probeA = net.createConnection(socketPath);
    deferCleanup(t, () => {
      probeA.destroy();
    });
    await once(probeA, "connect");
    probeA.end();

    await hubA.close();
    assert.ok(probe.mock.calls.some(({ arguments: [file] }) => file === directory));
    assert.equal(hubB.controlSocketPath, null, "no watch wake preceded the fallback");
    t.mock.timers.runAll();
    t.mock.timers.reset();
    await waitFor(() => (hubB.controlSocketPath === socketPath ? true : undefined));
    const reply = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection(socketPath);
      client.setEncoding("utf8");
      let buf = "";
      client.once("error", reject);
      client.once("connect", () => {
        client.write(
          `${JSON.stringify({ type: "hook", payload: { hookEventName: "PreToolUse" } })}\n`,
        );
      });
      client.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes("\n")) {
          client.end();
          resolve(buf.trim());
        }
      });
    });
    assert.deepEqual(json(reply), { decision: "allow" });

    // If a successor binds a fresh inode after an external replace, Hub B's close must not remove it.
    const successor = net.createServer();
    deferCleanup(
      t,
      () =>
        new Promise<void>((resolve) => {
          successor.close(() => resolve());
        }),
    );
    rmSync(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      successor.once("error", reject);
      successor.listen(socketPath, () => resolve());
    });

    await hubB.close();
    assert.equal(existsSync(socketPath), true);
    const probeSuccessor = net.createConnection(socketPath);
    deferCleanup(t, () => {
      probeSuccessor.destroy();
    });
    await once(probeSuccessor, "connect");
    probeSuccessor.end();
  },
);

nodeTest(
  "AgyBridgeHub rechecks a watcher notification received during a live socket probe",
  { timeout: 5000 },
  async (t) => {
    isolatedAgent(t, "agy-agent-");
    const lsPid = process.pid + 100_000;
    const socketPath = prepareAgyControlSocketPath(lsPid);
    const owner = net.createServer();
    deferCleanup(t, () => {
      owner.close();
    });
    owner.listen(socketPath);
    await once(owner, "listening");

    const hub = new AgyBridgeHub(lsPid);
    deferCleanup(t, () => hub.close());
    const observed = Promise.withResolvers<undefined>();
    const lstat = fs.lstatSync;
    let retired = false;
    t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
      if (retired && args[0] === socketPath) {
        observed.resolve(undefined);
      }
      return lstat(...args);
    });
    const watches = t.mock.method(fs, "watch");
    const connect = net.createConnection;
    const held = Promise.withResolvers<() => void>();
    let connections = 0;
    // Leave the controlled probe pending until the real watcher receipt, even on a busy host.
    t.mock.method(AbortSignal, "timeout", () => t.signal, { times: 2 });
    t.mock.method(net, "createConnection", (options: net.NetConnectOpts) => {
      const socket = connect(options);
      if (++connections === 2) {
        // Intercept only the notification from the actual post-arm connect. The socket
        // has connected, but the hub cannot finish the liveness probe until released.
        const emit = socket.emit.bind(socket);
        const gate = t.mock.method(socket, "emit", (event: string | symbol, ...args: unknown[]) => {
          if (event !== "connect") {
            return emit(event, ...args);
          }
          held.resolve(() => {
            gate.mock.restore();
            socket.emit("connect");
          });
          return true;
        });
      }
      return socket;
    });
    mockFallbackClock(t);

    assert.equal(await hub.start(), null);
    const release = await held.promise;
    try {
      if (process.platform !== "darwin") {
        const watcher = watches.mock.calls[0]?.result;
        assert.ok(watcher);
        watcher.once("change", () => observed.resolve(undefined));
      }
      owner.close();
      retired = true;
      await observed.promise;
      assert.equal(connections, 2, "the real notification arrived during the held probe");
      assert.equal(hub.controlSocketPath, null);
    } finally {
      release();
    }
    await waitFor(() => (hub.controlSocketPath === socketPath ? true : undefined));
  },
);
