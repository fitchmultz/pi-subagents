import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import {
  parseObserveCliArgs,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import {
  formatExternalAgentNotice,
  sliceLastPage,
} from "../../src/pi-intercom/harness/delivery.ts";
import {
  harnessSubagentsStatusPath,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { executeExternalIntercomTool } from "../../src/pi-intercom/harness/peer-tools.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import { sessionBusyState, type SessionInfo } from "../../src/pi-intercom/types.ts";
import { text } from "../support/assertions.ts";
import { sampleCodexSession } from "../support/pi-intercom-harnesses.ts";

nodeTest("past EOF returns an empty final external page with the true total", () => {
  const session = sampleCodexSession();
  assert.deepEqual(
    sliceLastPage({ session, entryId: "answer", fullText: "hi", offset: 99, limit: 10 }),
    {
      session,
      entryId: "answer",
      text: "",
      offset: 2,
      totalLength: 2,
    },
  );
});

nodeTest("sessionBusyState recognizes working statuses alongside thinking and tool states", () => {
  const base: SessionInfo = { id: "peer-1", cwd: "/tmp", model: "claude" };
  assert.equal(sessionBusyState({ ...base, status: "idle" }), "idle");
  assert.equal(sessionBusyState({ ...base, status: "idle · waiting" }), "idle");
  assert.equal(sessionBusyState({ ...base, status: "thinking" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "working" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "working · auditing" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "tool: bash" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "custom" }), "unknown");
});

nodeTest("externalPeerId and parseExternalPeerId round-trip agy, claude, and codex owners", () => {
  for (const [harness, id] of [
    ["agy", "conv-12345678"],
    ["claude", "11111111-2222-3333-4444-555555555555"],
    ["codex", "01a276bb-c431-7c22-a1c2-404e43308592"],
  ] as const) {
    const peer = externalPeerId(harness, id);
    assert.equal(peer, `${harness}-${id}`);
    assert.deepEqual(parseExternalPeerId(peer), { harness, sessionId: id });
  }
  assert.equal(parseExternalPeerId("pi-1234567890abcdef"), undefined);
  assert.throws(() => externalPeerId("claude", "bad/id"), /Invalid Claude Code session ID/);
});

nodeTest(
  "observe-cli resolves --owner flags and active subagents for Claude and Codex",
  async (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env["HOME"]), "obs-multi-"));
    const agentDir = path.resolve(
      text(
        process.env["PI_CODING_AGENT_DIR"] ?? path.join(text(process.env["HOME"]), ".pi", "agent"),
      ),
    );
    const claudeId = "claude-obs-11112222";
    const claudeOwner = externalPeerId("claude", claudeId);
    const sleeper = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
    t.after(() => {
      if (sleeper.pid !== undefined && sleeper.pid > 0) {
        try {
          process.kill(-sleeper.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(harnessSubagentsStatusPath("claude", claudeId), { force: true });
      rmSync(ownerDirectory(agentDir, claudeOwner), { recursive: true, force: true });
    });
    await once(sleeper, "spawn");
    assert.ok(sleeper.pid !== undefined);

    assert.deepEqual(parseObserveCliArgs(["--owner", claudeOwner, "run-xyz"]), {
      owner: claudeOwner,
      runId: "run-xyz",
      waitOnEmpty: false,
      help: false,
    });
    assert.deepEqual(
      resolveAgyObserverTarget({ owner: claudeOwner }, { home: fakeHome, env: {} }),
      {
        owner: claudeOwner,
        conversationId: claudeId,
        source: "flag",
      },
    );

    const base = ownerDirectory(agentDir, claudeOwner);
    const runDir = path.join(base, "run-claude-live");
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(fakeHome, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: "run-claude-live",
      rootId: "run-claude-live",
      owner: claudeOwner,
      cwd: fakeHome,
      agentDir,
      sdk: fakeHome,
      entry: path.join(fakeHome, "entry.js"),
      sessionFile,
      sessionId: "sess-claude-live",
      prompt: "Check auth",
      context: "fresh",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "actor.lock", "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-claude-live",
    });
    writeHarnessSubagentsStatus("claude", claudeId, {
      version: 1,
      harness: "claude",
      conversationId: claudeId,
      owner: claudeOwner,
      mcpPid: process.pid,
      updatedAt: Date.now(),
      activeCount: 1,
      active: [
        {
          id: "run-claude-live",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          thinking: "low",
          status: "running",
          pid: sleeper.pid,
          createdAt: 1000,
        },
      ],
    });

    assert.deepEqual(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), {
      owner: claudeOwner,
      conversationId: claudeId,
      source: "active-status",
    });
    assert.deepEqual(
      resolveAgyObserverTarget({ conversationId: claudeId }, { home: fakeHome, env: {} }),
      {
        owner: claudeOwner,
        conversationId: claudeId,
        source: "flag",
      },
    );
  },
);

nodeTest("sliceLastPage keeps UTF-16 surrogate pairs intact at page boundaries", () => {
  const session = sampleCodexSession();
  const page = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 0,
    limit: 2,
  });
  assert.ok(!("error" in page));
  assert.equal(page.entryId, "answer");
  assert.equal(page.text, "A");
  assert.equal(page.offset, 0);
  assert.equal(page.totalLength, 5);
  assert.equal(page.nextOffset, 1);

  const next = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 1,
    limit: 2,
  });
  assert.ok(!("error" in next));
  assert.equal(next.entryId, "answer");
  assert.equal(next.text, "😀");
  assert.equal(next.offset, 1);
  assert.equal(next.nextOffset, 3);

  const alignedOffset = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 2,
    limit: 10,
  });
  assert.ok(!("error" in alignedOffset));
  assert.equal(alignedOffset.entryId, "answer");
  assert.equal(alignedOffset.text, "😀BC");
  assert.equal(alignedOffset.offset, 1);

  const snappedPage = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 2,
    limit: 2,
  });
  assert.ok(!("error" in snappedPage));
  assert.equal(snappedPage.text, "😀");
  assert.equal(snappedPage.offset, 1);
  assert.equal(snappedPage.nextOffset, 3);

  const single = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "😀",
    offset: 0,
    limit: 1,
  });
  assert.ok(!("error" in single));
  assert.equal(single.entryId, "answer");
  assert.equal(single.text, "😀");
  assert.equal(single.nextOffset, undefined);
});

nodeTest("external notices prefer explicit details.status over result.status", () => {
  const notice: Completion = {
    id: "run-12345678",
    owner: "claude-conv-1234",
    message: {
      customType: "agent-completion",
      origin: { kind: "agent", name: "test" },
      content: "Child exited before saving a result.",
      display: true,
      details: { status: "interrupted", result: { status: "completed" } },
    },
  };
  const formatted = formatExternalAgentNotice(notice);
  assert.equal(formatted.title, "Child run interrupted (run-1234)");
  assert.match(formatted.text, /Child run interrupted/);
});

nodeTest(
  "external list and status mark peers without a last reader and preserve last page limit",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const { peer } = createManagedClaudePeer(
      loadConfig(() => undefined),
      "external-reader-check",
      {
        cwd,
      },
    );
    t.after(() => peer.close());
    await peer.ensureConnected();
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    await sender.connect(
      { name: "external-sender-check", cwd, model: "fixture", status: "idle" },
      "external-sender-check",
    );
    peer.recordCompletedReply("ABCDEFGHIJ", "reply-1");

    const list = await peer.executeTool({ action: "list" }, undefined);
    const listText = text(list.content[0]?.text);
    assert.match(listText, /• external-sender-check .*no last reader/);
    assert.equal(listText.match(/no last reader/g)?.length, 1);
    const status = await peer.executeTool({ action: "status" }, undefined);
    const statusText = text(status.content[0]?.text);
    assert.match(statusText, /• external-sender-check .*no last reader/);
    assert.equal(statusText.match(/no last reader/g)?.length, 1);

    const last = await peer.executeTool(
      { action: "last", to: peer.peerId, offset: 0, limit: 4 },
      undefined,
    );
    assert.match(text(last.content[1]?.text), /"offset":4/);
    assert.match(text(last.content[1]?.text), /"limit":4/);
  },
);

nodeTest(
  "executeExternalIntercomTool validates missing last target and long claim before connecting",
  async () => {
    let connectCalls = 0;
    const config = {
      ...loadConfig(() => undefined),
      device: "local-box",
      otherDevices: ["remote-box"],
    };
    const peer = {
      ensureConnected: () => {
        connectCalls += 1;
        return Promise.reject(new Error("should not connect"));
      },
      devices: new RemoteDevices(config, false),
      wakeStatusNote: () => "fixture",
      queuedInboundCount: () => 0,
      setWorkingOn: () => undefined,
      markActivity: () => undefined,
      syncPresence: () => undefined,
    };

    const missingTo = await executeExternalIntercomTool(peer, { action: "last" }, undefined);
    assert.equal(missingTo.isError, true);
    assert.match(text(missingTo.content[0]?.text), /Missing 'to' parameter/);

    const longClaim = await executeExternalIntercomTool(
      peer,
      { action: "claim", message: "x".repeat(300) },
      undefined,
    );
    assert.equal(longClaim.isError, true);
    assert.match(text(longClaim.content[0]?.text), /Shorten the claim/);

    assert.equal(connectCalls, 0);
  },
);
