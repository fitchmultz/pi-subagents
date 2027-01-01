import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import { localActorAlive } from "../../src/agent/actor-spawn.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { ParkedChildren } from "../../src/agent/parking.ts";
import { actor, ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { harnessSubagentsStatusPath } from "../../src/pi-intercom/harness/paths.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, readJson, record, text } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import {
  armClaudeWaiter,
  delegationFixture,
  installFakeCodexCli,
  isolateCodexHome,
  isolatedAgent,
  mcpText,
  readJsonLines,
  runClaudeHook,
  runCodexHook,
  startStdioMcp,
  waitFor,
} from "../support/external-harness-fixtures.ts";

isolateCodexHome();

nodeTest(
  "external owner reconciles an admitted child after PID reuse without an exit receipt",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const agentDir = isolatedAgent(t);
    const notices: Completion[] = [];
    const owner = new ExternalAgentOwner({
      owner: "claude-recycled",
      cwd: () => agentDir,
      deliverNotice: (notice, callbacks) => {
        notices.push(notice);
        callbacks.commit();
        return Promise.resolve();
      },
    });
    const standIn = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    deferCleanup(t, () => {
      standIn.kill();
    });
    deferCleanup(t, () => owner.close());
    await once(standIn, "spawn");
    assert.ok(standIn.pid !== undefined);
    const live = ownIdentity(standIn.pid);
    const stale =
      process.platform === "linux"
        ? live.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) - 1n))
        : live.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    assert.notEqual(stale, live.identity);
    const launch = { ...usageLaunch(path.join(agentDir, "child.jsonl")), owner: owner.owner };
    const dir = path.join(owner.base, launch.id);
    writeFileSync(launch.sessionFile, "");
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "admissions", `${launch.id}.json`), {
      id: launch.id,
      action: "run",
      runId: launch.id,
      at: 1,
      state: "accepted",
    });
    const claimFile = path.join(dir, "actor.lock", "process.json");
    write(claimFile, { ...live, identity: stale, token: "previous" });
    utimesSync(claimFile, new Date(0), new Date(0));
    const claim = actor(owner.base, launch);
    assert.ok(claim);
    assert.equal(localActorAlive(claim), undefined);
    await owner.runs({ action: "list" });
    owner.scan();
    assert.equal(owner.hasActiveWork(), true);
    const notice = await waitFor(() => notices[0], 4000);
    assert.equal(record(notice.message.details)["status"], "interrupted");
    assert.equal(notice.id, launch.id);
    assert.equal(owner.hasActiveWork(), false);
    assert.equal(standIn.exitCode, null);
    assert.equal(standIn.signalCode, null);
    assert.equal(existsSync(path.join(dir, "result.json")), false);
    assert.equal(existsSync(path.join(dir, "exit-previous.json")), false);
    owner.scan();
    assert.equal(owner.hasActiveWork(), false);
    assert.equal(notices.length, 1);
    assert.deepEqual(
      record(readJson(path.join(owner.base, "claude-receipts.json")))["completions"],
      [launch.id],
    );
  },
);

nodeTest(
  "a coalesced registration and wake restores a parked child and delivers retained mail once",
  { skip: !("readWorkingSession" in sdk) && "official Pi children remain resident" },
  async (t) => {
    const { workspace, agentDir, testRoot } = delegationFixture(t);
    setTestEnv(t, { SINGLE_AGENT_PARK_CLOCK: "park" });
    const makePeer = () =>
      createManagedClaudePeer(
        loadConfig(() => undefined),
        "park-reconnect",
        { cwd: workspace },
      ).peer;
    const first = makePeer();
    deferCleanup(t, () => first.close());
    await first.ensureConnected();
    const sender = new IntercomClient();
    const left = once(sender, "session_left");
    deferCleanup(t, () => sender.disconnect());
    await sender.connect(
      {
        cwd: workspace,
        model: "fixture",
        rootSessionId: first.peerId,
        parentSessionId: first.peerId,
      },
      "sibling",
    );
    const launched = await first.executeDelegate(
      { prompt: "PARK_FIRST", readOnly: true },
      undefined,
    );
    assert.notEqual(launched.isError, true, JSON.stringify(launched.content));
    const id = text(launched.details?.["id"]);
    const dir = path.join(ownerDirectory(agentDir, first.peerId), id);
    const childSession = text(record(readJson(path.join(dir, "launch.json")))["sessionId"]);
    const childId = nativePeerId(childSession);
    await waitFor(() => (existsSync(path.join(dir, "result.json")) ? true : undefined));
    writeFileSync(path.join(testRoot, "advance-clock"), "");
    const parked = path.join(dir, "parked.json");
    await waitFor(() => (existsSync(parked) ? true : undefined), 15_000);
    await first.close();
    assert.deepEqual(await left, [first.peerId]);
    assert.equal((await sender.send(childId, { text: "ONE_RETAINED_WAKE" })).queued, true);

    // Hold the real broker's bytes until both length-prefixed frames can enter one data event.
    const connect = net.connect;
    let combined = false;
    const hook = t.mock.method(net, "connect", (endpoint: string) => {
      const socket = connect(endpoint);
      const push = socket.push.bind(socket);
      let bytes: Buffer = Buffer.alloc(0);
      socket.push = (chunk: unknown) => {
        if (combined || !Buffer.isBuffer(chunk)) {
          return push(chunk);
        }
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length < 4) {
          return true;
        }
        const second = 4 + bytes.readUInt32BE(0);
        if (bytes.length < second + 4 || bytes.length < second + 4 + bytes.readUInt32BE(second)) {
          return true;
        }
        assert.equal(record(json(bytes.subarray(4, second).toString()))["type"], "registered");
        assert.equal(
          record(
            json(bytes.subarray(second + 4, second + 4 + bytes.readUInt32BE(second)).toString()),
          )["type"],
          "wake",
        );
        combined = true;
        return push(bytes);
      };
      return socket;
    });
    const wakes = t.mock.method(ParkedChildren.prototype, "wake");
    const next = makePeer();
    deferCleanup(t, () => next.close());
    const active = await next.ensureConnected();
    hook.mock.restore();
    assert.equal(combined, true);
    assert.equal(active.sessionId, first.peerId);
    const requests = () =>
      readJsonLines(path.join(testRoot, "requests.jsonl")).filter((r) =>
        JSON.stringify(r["context"]).includes("ONE_RETAINED_WAKE"),
      );
    await waitFor(() => requests()[0], 15_000);
    await active.listSessions();
    assert.equal(existsSync(parked), false);
    assert.deepEqual(
      wakes.mock.calls.map((call) => call.arguments[0]),
      [childId],
    );
    assert.equal(requests().length, 1);
    assert.equal(
      readJsonLines(path.join(testRoot, "native-actor-starts.jsonl")).filter(
        (r) => r["sessionId"] === childSession,
      ).length,
      2,
    );
  },
);

nodeTest(
  "Claude Code and Codex delegate native Pi child runs and receive completion wakes with subagent status",
  async (t) => {
    const { workspace, testRoot, agentDir } = delegationFixture(t);
    const fakeCodex = installFakeCodexCli(t, testRoot);
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    await hub.start();
    deferCleanup(t, () => hub.close());

    const claudeSessionId = "22222222-bbbb-4ccc-8ddd-333333333333";
    const codexThreadId = "01a276bb-ffff-7c22-a1c2-404e43308599";
    const codexMeta = { threadId: codexThreadId, sessionId: codexThreadId };

    await runClaudeHook({
      hook_event_name: "SessionStart",
      session_id: claudeSessionId,
      cwd: workspace,
    });
    const claudeMcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
      CLAUDE_PROJECT_DIR: workspace,
    });
    const codexMcp = await startStdioMcp(t, "src/pi-intercom/codex/mcp-server.ts");

    // Codex rejects context: "fork" explicitly.
    const forkResp = await codexMcp.tool(
      "delegate",
      { prompt: "MUST_NOT_FORK", context: "fork" },
      codexMeta,
    );
    assert.equal(record(forkResp["result"])["isError"], true);
    assert.match(
      mcpText(forkResp),
      /Codex sessions do not have a native Pi session journal to fork/,
    );

    // Claude delegates a held native Pi child run, observes subagent status file and Intercom child listing.
    const delegateResp = await claudeMcp.tool("delegate", {
      prompt: "HOLD:claude",
      name: "claude-pi-worker",
      readOnly: true,
      thinking: "low",
    });
    assert.notEqual(record(delegateResp["result"])["isError"], true, mcpText(delegateResp));
    const runId = text(record(json(mcpText(delegateResp)))["id"]);

    const requestsPath = path.join(testRoot, "requests.jsonl");
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:claude"),
      15_000,
    );
    assert.equal(existsSync(harnessSubagentsStatusPath("claude", claudeSessionId)), true);

    const childrenList = await waitFor(async () => {
      const body = mcpText(await claudeMcp.tool("intercom", { action: "list", children: true }));
      return body.includes("claude-pi-worker") ? body : undefined;
    }, 10_000);
    assert.match(childrenList, /claude-pi-worker/);

    // Transition Claude to idle on Stop, arm asyncRewake waiter, release child, verify exit 2 wake.
    await runClaudeHook({ hook_event_name: "Stop", session_id: claudeSessionId, cwd: workspace });
    const waiter = await armClaudeWaiter(claudeMcp, claudeSessionId);
    writeFileSync(path.join(testRoot, "release-claude"), "ok");
    assert.equal(await waiter.exitCode, 2);
    assert.match(waiter.stderr(), new RegExp(runId));
    assert.match(waiter.stderr(), /CHILD_LITERAL_RESULT:HOLD:claude/);
    assert.match(
      mcpText(await claudeMcp.tool("agent_runs", { action: "inspect", id: runId })),
      /CHILD_LITERAL_RESULT:HOLD:claude/,
    );

    // A child finishes during inference. Failure hands the batch to the idle queue.
    await runCodexHook({
      hook_event_name: "SessionStart",
      session_id: codexThreadId,
      cwd: workspace,
    });
    const codexDelegateResp = await codexMcp.tool(
      "delegate",
      { prompt: "HOLD:codex", name: "codex-pi-worker", readOnly: true, thinking: "low" },
      codexMeta,
    );
    assert.notEqual(
      record(codexDelegateResp["result"])["isError"],
      true,
      mcpText(codexDelegateResp),
    );
    const codexRunId = text(record(json(mcpText(codexDelegateResp)))["id"]);
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:codex"),
      15_000,
    );
    assert.equal(existsSync(harnessSubagentsStatusPath("codex", codexThreadId)), true);

    await runCodexHook({
      hook_event_name: "PreModelRequest",
      session_id: codexThreadId,
      cwd: workspace,
    });
    writeFileSync(path.join(testRoot, "release-codex"), "ok");
    await waitFor(async () => {
      const status = await codexMcp.tool("intercom", { action: "status" }, codexMeta);
      return mcpText(status).includes("Queued inbound messages: 1") ? true : undefined;
    });
    await runCodexHook({
      hook_event_name: "PostModelRequest",
      status: "failed",
      error: "quota",
      session_id: codexThreadId,
      cwd: workspace,
    });
    const codexCompletion = await waitFor(() => readJsonLines(fakeCodex.log)[0], 10_000);
    const codexArgv = codexCompletion["argv"];
    assert.ok(Array.isArray(codexArgv));
    assert.equal(codexArgv[0], "queue");
    assert.equal(codexArgv[2], codexThreadId);
    assert.match(text(codexArgv[4]), new RegExp(codexRunId));
    assert.match(text(codexArgv[4]), /CHILD_LITERAL_RESULT:HOLD:codex/);
    const receipts = path.join(
      ownerDirectory(agentDir, externalPeerId("codex", codexThreadId)),
      "codex-receipts.json",
    );
    await waitFor(() => (existsSync(receipts) ? true : undefined));
    assert.deepEqual(record(readJson(receipts))["completions"], [codexRunId]);
    assert.deepEqual(
      await runCodexHook({
        hook_event_name: "UserPromptSubmit",
        session_id: codexThreadId,
        cwd: workspace,
      }),
      {},
    );
    assert.equal(readJsonLines(fakeCodex.log).length, 1);

    await runClaudeHook({ hook_event_name: "SessionEnd", session_id: claudeSessionId });
    await runCodexHook({ hook_event_name: "SessionEnd", session_id: codexThreadId });
    await claudeMcp.close();
    await codexMcp.close();
  },
);
