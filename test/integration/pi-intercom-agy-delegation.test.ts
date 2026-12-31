import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { agyConversationIndexPath, agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { json, record, text } from "../support/assertions.ts";
import {
  agyMeta,
  delegationFixture,
  installFakeAgentApiWake,
  mcpText,
  readJsonLines,
  runAgyHook,
  startAgyMcp,
  waitFor,
} from "../support/external-harness-fixtures.ts";

nodeTest(
  "agy MCP server delegates native Pi child runs, delivers wake and hook completions without duplicates, and manages runs via agent_runs",
  async (t) => {
    const { workspace, testRoot, env } = delegationFixture(t, {
      agentPrefix: "agy-agent-",
      rootPrefix: "agy-delegate-root-",
      thinking: "medium",
      bindEnv: false,
    });
    const subWorkspace = path.join(testRoot, "sub-workspace");
    mkdirSync(subWorkspace, { recursive: true });

    const mcp = await startAgyMcp(t, env);
    const convId = "conv-delegate-11112222";
    const peerId = agyPeerId(convId);
    const meta = agyMeta(convId);

    await runAgyHook({ hookEventName: "SessionStart", conversationId: convId, cwd: workspace });

    // Empty inventory before any delegation, and honest rejection of context: "fork".
    const initialList = await mcp.tool("agent_runs", { action: "list" }, meta);
    assert.notEqual(record(initialList["result"])["isError"], true);
    assert.equal(mcpText(initialList), "No saved agent runs.");

    const forkResp = await mcp.tool("delegate", { prompt: "MUST_NOT_FORK", context: "fork" }, meta);
    assert.equal(record(forkResp["result"])["isError"], true);
    assert.match(mcpText(forkResp), /native Pi session journal to fork/);
    assert.match(mcpText(forkResp), /context: "fresh"/);

    // Spawn a real held child run with readOnly: true, explicit cwd, thinking, and null optional fields.
    const delegateResp = await mcp.tool(
      "delegate",
      {
        prompt: "HOLD:first",
        name: "readonly-auditor",
        cwd: subWorkspace,
        readOnly: true,
        context: null,
        model: "null",
        thinking: "high",
      },
      meta,
    );
    assert.notEqual(record(delegateResp["result"])["isError"], true, mcpText(delegateResp));
    const launchReceipt = record(json(mcpText(delegateResp)));
    const run1Id = text(launchReceipt["id"]);
    assert.equal(launchReceipt["receipt"], "launch");
    assert.equal(launchReceipt["readOnly"], true);
    assert.equal(launchReceipt["thinking"], "high");
    assert.equal(launchReceipt["model"], "single-agent-fixture/literal-model");

    // Active status snapshot is immediately published for AGY statusline consumers before completion.
    const liveStatus = readHarnessSubagentsStatus("agy", convId);
    assert.ok(liveStatus !== undefined, "expected active status snapshot right after delegate");
    assert.equal(liveStatus.activeCount, 1);
    const [liveRun] = liveStatus.active;
    assert.ok(liveRun !== undefined);
    assert.equal(liveRun.id, run1Id);
    assert.equal(liveRun.name, "readonly-auditor");
    assert.equal(liveRun.provider, "single-agent-fixture");
    assert.equal(liveRun.model, "literal-model");
    assert.equal(liveRun.thinking, "high");
    assert.equal(liveRun.readOnly, true);

    const requestsPath = path.join(testRoot, "requests.jsonl");
    const firstReq = await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:first"),
      15_000,
    );
    assert.equal(firstReq["cwd"], realpathSync(subWorkspace));
    assert.equal(firstReq["root"], peerId);
    assert.equal(firstReq["parent"], peerId);
    assert.equal(firstReq["thinking"], "high");
    assert.equal(firstReq["model"], "literal-model");

    // Intercom lists the running child under agy's group, and switching active main does not retire it.
    const intercomWithChildren = await waitFor(async () => {
      const body = mcpText(await mcp.tool("intercom", { action: "list", children: true }, meta));
      return body.includes("readonly-auditor") ? body : undefined;
    }, 10_000);
    assert.match(intercomWithChildren, /readonly-auditor/);

    await runAgyHook({
      hookEventName: "SessionStart",
      conversationId: "conv-other-33334444",
      cwd: workspace,
    });
    const runsWhileRunning = mcpText(await mcp.tool("agent_runs", { action: "list" }, meta));
    assert.match(runsWhileRunning, new RegExp(`${run1Id} running`));
    assert.match(runsWhileRunning, /\[read-only\]/);

    const { wakeLog, wakePath } = installFakeAgentApiWake(workspace, convId);
    writeFileSync(path.join(testRoot, "release-first"), "ok");

    const wakeEntry = await waitFor(() => readJsonLines(wakeLog)[0], 15_000);
    const wakeArgv = wakeEntry["argv"];
    assert.ok(Array.isArray(wakeArgv));
    assert.equal(wakeArgv[0], "agentapi");
    assert.equal(wakeArgv[1], "send-message");
    assert.equal(wakeArgv[3], convId);
    assert.match(text(wakeArgv[2]), /^--title=Child run completed/);
    assert.match(text(wakeArgv[4]), new RegExp(run1Id));
    assert.match(text(wakeArgv[4]), /CHILD_LITERAL_RESULT:HOLD:first/);
    assert.match(text(wakeArgv[4]), /agent_runs/);
    assert.equal(existsSync(harnessSubagentsStatusPath("agy", convId)), false);

    // Durable receipt prevents duplicate hook delivery after agentapi succeeded.
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );

    // Inspect output, remove wake credentials, and verify continue delivers via Stop hook once.
    assert.match(
      mcpText(
        await mcp.tool(
          "agent_runs",
          { action: "inspect", id: run1Id, offset: 0, length: 128 },
          meta,
        ),
      ),
      /CHILD_LITERAL_RESULT:HOLD:first/,
    );

    rmSync(wakePath, { force: true });
    const continueResp = await mcp.tool(
      "agent_runs",
      { action: "continue", id: run1Id, prompt: "SECOND_TURN_AUDIT" },
      meta,
    );
    assert.notEqual(record(continueResp["result"])["isError"], true, mcpText(continueResp));
    const run2Id = text(record(json(mcpText(continueResp)))["id"]);
    assert.notEqual(run2Id, run1Id);

    const hookDelivered = await waitFor(async () => {
      const resp = await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      });
      return resp["decision"] === "continue" ? text(resp["reason"]) : undefined;
    }, 15_000);
    assert.match(hookDelivered, new RegExp(run2Id));
    assert.match(hookDelivered, /CHILD_LITERAL_RESULT:SECOND_TURN_AUDIT/);
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );

    // Spawn another held run and stop it cleanly via agent_runs({ action: "stop" }).
    await mcp.tool("agent_runs", { action: "stop", id: run1Id }, meta);
    const stopTargetResp = await mcp.tool(
      "delegate",
      { prompt: "HOLD:stopme", context: "fresh" },
      meta,
    );
    const run3Id = text(record(json(mcpText(stopTargetResp)))["id"]);
    assert.equal(readHarnessSubagentsStatus("agy", convId)?.activeCount, 1);
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:stopme"),
      15_000,
    );
    const stopCall = await mcp.tool("agent_runs", { action: "stop", id: run3Id }, meta);
    assert.notEqual(record(stopCall["result"])["isError"], true, mcpText(stopCall));
    await waitFor(async () => {
      const body = mcpText(await mcp.tool("agent_runs", { action: "inspect", id: run3Id }, meta));
      return /^Agent run \S+: (?:stopped|cancelled)\b/m.test(body) ? body : undefined;
    }, 15_000);
    await waitFor(
      () => (!existsSync(harnessSubagentsStatusPath("agy", convId)) ? true : undefined),
      5_000,
    );

    // Drain any stop notice, reconnect MCP, and verify saved runs persist without redelivering.
    await runAgyHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    await mcp.close();

    const mcp2 = await startAgyMcp(t, env);
    await runAgyHook({ hookEventName: "SessionStart", conversationId: convId, cwd: workspace });
    const reconnectedList = mcpText(await mcp2.tool("agent_runs", { action: "list" }, meta));
    assert.match(reconnectedList, new RegExp(run2Id));
    assert.match(reconnectedList, new RegExp(run3Id));
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );
    await mcp2.close();
  },
);

nodeTest("agy MCP server preserves the native read-only write restriction", async (t) => {
  const { workspace, testRoot, env } = delegationFixture(t, {
    agentPrefix: "agy-agent-",
    rootPrefix: "agy-read-only-",
    thinking: "off",
    bindEnv: false,
  });

  const mcp = await startAgyMcp(t, env);
  const convId = "conv-read-only-22223333";
  await runAgyHook({ hookEventName: "SessionStart", conversationId: convId, cwd: workspace });
  const { wakeLog } = installFakeAgentApiWake(testRoot, convId);

  const roResp = await mcp.tool(
    "delegate",
    { prompt: "READ_ONLY_TRY_WRITE", readOnly: true },
    agyMeta(convId),
  );
  const roRunId = text(record(json(mcpText(roResp)))["id"]);
  const roWake = await waitFor(
    () =>
      readJsonLines(wakeLog).find((entry) => {
        const argv = entry["argv"];
        return Array.isArray(argv) && text(argv[4]).includes(roRunId);
      }),
    15_000,
  );
  assert.ok(Array.isArray(roWake["argv"]));
  assert.match(text(roWake["argv"][4]), /This child is read-only/iu);
  assert.equal(existsSync(path.join(workspace, "blocked.txt")), false);
  assert.equal(existsSync(harnessSubagentsStatusPath("agy", convId)), false);
});

nodeTest(
  "agy tool call targeting an idle non-active conversation does not retire it before use",
  async (t) => {
    const { workspace, testRoot, env } = delegationFixture(t, {
      agentPrefix: "agy-agent-",
      rootPrefix: "agy-idle-target-",
      thinking: "off",
      bindEnv: false,
    });

    const mcp = await startAgyMcp(t, env);
    const convA = "conv-idle-target-aaaa";
    const convB = "conv-idle-target-bbbb";
    const metaA = agyMeta(convA);

    await runAgyHook({ hookEventName: "SessionStart", conversationId: convA, cwd: workspace });
    const delegateResp = await mcp.tool(
      "delegate",
      { prompt: "HOLD:idletarget", name: "idle-worker" },
      metaA,
    );
    assert.notEqual(record(delegateResp["result"])["isError"], true, mcpText(delegateResp));

    const requestsPath = path.join(testRoot, "requests.jsonl");
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:idletarget"),
      15_000,
    );

    // Switch activeMainId to convB, then Stop convA while its child run is still active.
    await runAgyHook({ hookEventName: "SessionStart", conversationId: convB, cwd: workspace });
    assert.deepEqual(
      await runAgyHook({
        hookEventName: "Stop",
        conversationId: convA,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
    );
    assert.equal(existsSync(agyConversationIndexPath(convA)), true);

    // Finish convA's child run via wake so convA becomes idle with empty queue and zero active runs.
    const { wakeLog } = installFakeAgentApiWake(workspace, convA);
    writeFileSync(path.join(testRoot, "release-idletarget"), "ok");
    await waitFor(() => readJsonLines(wakeLog)[0], 15_000);
    await waitFor(
      () => (!existsSync(harnessSubagentsStatusPath("agy", convA)) ? true : undefined),
      5_000,
    );

    // Explicitly targeting convA with a tool call must NOT retire convA before returning it.
    const statusResp = await mcp.tool("intercom", { action: "status" }, metaA);
    assert.notEqual(record(statusResp["result"])["isError"], true, mcpText(statusResp));
    assert.match(mcpText(statusResp), new RegExp(`Session ID: ${agyPeerId(convA)}`));
  },
);
