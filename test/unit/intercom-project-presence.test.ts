import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session as BridgeSession } from "../../src/pi-intercom/bridge-session.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { applyClaudeHookEvent } from "../../src/pi-intercom/claude/hooks.ts";
import { CodexAppServerPool } from "../../src/pi-intercom/codex/app-server.ts";
import { applyCodexHookEvent } from "../../src/pi-intercom/codex/hooks.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import {
  createManagedClaudePeer,
  createManagedCodexPeer,
} from "../../src/pi-intercom/harness/daemon-peers.ts";
import type { HarnessKind } from "../../src/pi-intercom/harness/types.ts";
import intercom from "../../src/pi-intercom/index.ts";
import type { ToolResultLike } from "../../src/pi-intercom/runtime-types.ts";
import { hasErrorCode } from "../../src/shared/unknown.ts";
import { numberValue, record, records, text, textAt } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  currentGitPath,
  initGitRepo,
  installGitCounter,
  makeGitTempDir,
  originHash,
  prependGitShim,
  runRealGit,
} from "../support/git-probe-fixtures.ts";
import { registeredSession, waitFor, waitForValue } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";

const config = loadConfig(() => undefined);
const bridgeId = `remote-${"a".repeat(64)}`;

function projectKey(project: string): string {
  return originHash(`github.com/fixture/${project}`);
}

function origin(project: string): string {
  return `https://github.com/fixture/${project}.git`;
}

function checkout(t: TestContext) {
  const root = makeGitTempDir(t, "ic-git-");
  const cwd = initGitRepo(join(root, "checkout"));
  const include = join(root, "origin.config");
  const writeInclude = (name: string) =>
    writeFileSync(include, `[remote "origin"]\n\turl = ${origin(name)}\n`);
  writeInclude("alpha");
  runRealGit(cwd, ["config", "--local", "include.path", include]);
  const setOrigin = (name: string) => {
    runRealGit(cwd, ["config", "--local", "--unset", "include.path"]);
    runRealGit(cwd, ["config", "--local", "remote.origin.url", origin(name)]);
    assert.equal(runRealGit(cwd, ["remote", "get-url", "origin"]), origin(name));
  };
  const failOnce = join(root, "fail-next");
  const calls = installGitCounter(t, root, failOnce);
  return { root, cwd, writeInclude, setOrigin, calls, failNext: () => writeFileSync(failOnce, "") };
}

async function observer(t: TestContext, project?: string): Promise<IntercomClient> {
  const client = new IntercomClient();
  deferCleanup(t, () => client.disconnect());
  const id = `fixture-${project ?? "observer"}`;
  await client.connect(
    {
      cwd: `/fixture/${id}`,
      name: id,
      model: "fixture",
      ...(project === undefined ? {} : { repoKey: projectKey(project) }),
    },
    id,
  );
  return client;
}

function harnessPeer(t: TestContext, harness: HarnessKind, cwd: string) {
  const sessionId = `fixture-${harness}`;
  const closePeer = () => assert.fail("unexpected close hook");
  if (harness === "agy") {
    const peer = new AgyPeer(sessionId, config, { cwd });
    deferCleanup(t, () => peer.close());
    return {
      peer,
      hook: (nextCwd = cwd) => peer.onHookEvent({ hookEventName: "PreInvocation", cwd: nextCwd }),
    };
  }
  if (harness === "claude") {
    const { peer } = createManagedClaudePeer(config, sessionId, { cwd });
    deferCleanup(t, () => peer.close());
    return {
      peer,
      hook: () =>
        applyClaudeHookEvent(
          peer,
          { hookEventName: "UserPromptSubmit", cwd },
          { closePeer, cancelWaiter: () => undefined },
        ),
    };
  }
  const appServers = new CodexAppServerPool();
  const { peer } = createManagedCodexPeer({
    config,
    appServers,
    sessionId,
    codexHome: undefined,
    initial: { cwd },
  });
  deferCleanup(t, () => peer.close());
  return {
    peer,
    hook: () =>
      applyCodexHookEvent(peer, { hookEventName: "UserPromptSubmit", cwd }, { closePeer }),
  };
}

function matchesProject(result: ToolResultLike): { alpha: boolean; beta: boolean } {
  const output = text(record(result.content[0])["text"]);
  assert.notEqual(result.isError, true, output);
  return { alpha: output.includes("fixture-alpha"), beta: output.includes("fixture-beta") };
}

for (const harness of ["claude", "codex", "agy"] as const) {
  nodeTest(
    `${harness} project lists and status refresh same-cwd included Git metadata`,
    { skip: process.platform === "win32" },
    async (t) => {
      isolatedAgent(t);
      const repo = checkout(t);
      await startBroker(t);
      const alpha = await observer(t, "alpha");
      await observer(t, "beta");
      const { peer } = harnessPeer(t, harness, repo.cwd);
      await peer.ensureConnected();
      const tool = (action: "list" | "status") =>
        peer.executeTool({ action, scope: "project" }, undefined).then(matchesProject);
      const row = async () => (await alpha.listSessions()).find(({ id }) => id === peer.peerId);
      assert.equal((await row())?.repoKey, projectKey("alpha"));
      assert.deepEqual(await tool("list"), { alpha: true, beta: false });

      repo.writeInclude("beta");
      assert.deepEqual(await Promise.all([tool("list"), tool("status")]), [
        { alpha: false, beta: true },
        { alpha: false, beta: true },
      ]);

      const settled = repo.calls();
      await Promise.all([tool("list"), tool("status")]);
      assert.equal(repo.calls(), settled, "settled list and status do not spawn Git");
    },
  );
}

nodeTest(
  "Claude, Codex, and agy hooks publish a direct origin change without a list or status call",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    await startBroker(t);
    const watcher = await observer(t);
    const peers = (["claude", "codex", "agy"] as const).map((harness) =>
      harnessPeer(t, harness, repo.cwd),
    );
    const ids = new Set(peers.map(({ peer }) => peer.peerId));
    await Promise.all(peers.map(({ peer }) => peer.ensureConnected()));
    const published = async () =>
      (await watcher.listSessions()).filter(({ id }) => ids.has(id)).map(({ repoKey }) => repoKey);
    assert.deepEqual(await published(), Array<string>(3).fill(projectKey("alpha")));
    repo.setOrigin("gamma");
    for (const { hook } of peers) {
      hook();
    }
    await waitFor(async () => {
      const keys = await published();
      return keys.length === 3 && keys.every((key) => key === projectKey("gamma"));
    }, "new Git presence from all three hooks");
  },
);

nodeTest(
  "a connected external peer republishes Git identity after a transient registration failure",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    await startBroker(t);
    const alpha = await observer(t, "alpha");
    repo.failNext();
    const { peer } = harnessPeer(t, "agy", repo.cwd);
    await peer.ensureConnected();
    const row = async () => (await alpha.listSessions()).find(({ id }) => id === peer.peerId);
    assert.equal((await row())?.repoKey, undefined, "connected before Git recovered");
    await waitFor(
      async () => (await row())?.repoKey === projectKey("alpha"),
      "idle Git retry",
      3300,
    );
    assert.deepEqual(
      matchesProject(await peer.executeTool({ action: "list", scope: "project" }, undefined)),
      { alpha: true, beta: false },
    );
  },
);

function bridgePeer(t: TestContext, cwd: string): BridgeSession {
  const bridge = new BridgeSession(
    {
      allowed: () => true,
      lost: () => undefined,
      retired: () => undefined,
      losses: () => 0,
    },
    { name: "fixture-bridge", fingerprint256: "a".repeat(64), cwd },
    Date.now() + 60_000,
  );
  deferCleanup(t, async () => {
    bridge.close(new Fault(410, "test_done", "Test cleanup."));
    await bridge.settled();
  });
  return bridge;
}

async function bridgeRow(
  bridge: BridgeSession,
  signal = new AbortController().signal,
  sessionId = bridgeId,
) {
  const result = await bridge.execute(
    { route: "GET /v1/list" },
    {
      requestId: "fixture-list",
      signal,
      onPeer: () => undefined,
      onEmptyInboxTimeout: () => undefined,
    },
  );
  const row = records(result["sessions"]).find((entry) => entry["id"] === sessionId);
  assert.ok(row);
  return row;
}

nodeTest(
  "the bridge list republishes same-cwd Git identity for other connected peers",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    await startBroker(t);
    const watcher = await observer(t);
    const bridge = bridgePeer(t, repo.cwd);
    assert.equal((await bridgeRow(bridge))["repoKey"], projectKey("alpha"));
    repo.writeInclude("beta");
    assert.equal((await bridgeRow(bridge))["repoKey"], projectKey("beta"));
    const settled = repo.calls();
    assert.equal((await bridgeRow(bridge))["repoKey"], projectKey("beta"));
    assert.equal(repo.calls(), settled, "unchanged bridge lists do not spawn Git");
    assert.equal(
      (await watcher.listSessions()).find(({ id }) => id === bridgeId)?.repoKey,
      projectKey("beta"),
    );
  },
);

nodeTest(
  "the bridge list exposes a connected peer's live workingOn claim, updates, and clears",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const peer = await observer(t, "alpha");
    const peerId = text(peer.sessionId);
    const bridge = bridgePeer(t, makeGitTempDir(t, "ic-bridge-"));
    const peerRow = () => bridgeRow(bridge, undefined, peerId);

    const initial = await peerRow();
    assert.equal("workingOn" in initial, false);
    assert.equal("workingOnUpdatedAt" in initial, false);

    const firstAt = 1_700_000_001_000;
    peer.updatePresence({
      workingOn: "pi-subagents feat/claim-visibility",
      workingOnUpdatedAt: firstAt,
    });
    await peer.listSessions();
    const claimed = await peerRow();
    assert.equal(claimed["workingOn"], "pi-subagents feat/claim-visibility");
    assert.equal(claimed["workingOnUpdatedAt"], firstAt);

    peer.updatePresence({ workingOn: "pi-subagents PR #512" });
    await peer.listSessions();
    const updated = await peerRow();
    assert.equal(updated["workingOn"], "pi-subagents PR #512");
    const updatedAt = numberValue(updated["workingOnUpdatedAt"]);
    assert.ok(Number.isFinite(updatedAt) && updatedAt > firstAt);

    peer.updatePresence({ workingOn: null });
    await peer.listSessions();
    const cleared = await peerRow();
    assert.equal("workingOn" in cleared, false);
    assert.equal("workingOnUpdatedAt" in cleared, false);
  },
);

/** Block the next Git process until it is released or its peer cancels it. */
function holdGit(t: TestContext, root: string) {
  const targetGit = currentGitPath();
  const stateDir = makeGitTempDir(t, "ic-gate-");
  const arm = join(stateDir, "arm");
  const ready = join(stateDir, "ready");
  const release = join(stateDir, "release");
  const probes = join(stateDir, "probes");
  writeFileSync(arm, "");
  prependGitShim(
    t,
    root,
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[4] === "rev-parse") fs.appendFileSync(${JSON.stringify(probes)}, "1");
const run = () => process.exit(require("node:child_process")
  .spawnSync(${JSON.stringify(targetGit)}, process.argv.slice(2), {stdio: "inherit"}).status ?? 1);
try { fs.renameSync(${JSON.stringify(arm)}, ${JSON.stringify(join(stateDir, "claimed"))}); }
catch (error) { if (error.code !== "ENOENT") throw error; run(); }
fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) run(); }, 5);
`,
    "gate",
  );
  return {
    ready: () =>
      waitForValue(() => {
        const pid = existsSync(ready) ? Number(readFileSync(ready, "utf8")) : 0;
        return pid > 0 ? pid : undefined;
      }, 1500),
    release: () => writeFileSync(release, ""),
    probes: () => (existsSync(probes) ? readFileSync(probes).length : 0),
  };
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (hasErrorCode(error, "ESRCH")) {
      return true;
    }
    throw error;
  }
}

nodeTest(
  "native list and send cancel only their waits on a pending project refresh",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    await startBroker(t);
    const alpha = await observer(t, "alpha");
    const beta = await observer(t, "beta");
    const native = await createNativeSessionFixture({
      cwd: repo.cwd,
      agentDir: getPiAgentDir(),
      configure: intercom,
    });
    deferCleanup(t, async () => {
      try {
        await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await native.dispose();
      }
    });
    const registered = await registeredSession(alpha, native.session.sessionManager.getSessionId());
    assert.equal(registered.repoKey, projectKey("alpha"));
    const tool = native.session.agent.state.tools.find(({ name }) => name === "intercom");
    assert.ok(tool);
    const messages: unknown[] = [];
    beta.on("message", (...args: unknown[]) => messages.push(args));

    const projectList = { action: "list", scope: "project" };
    const listAbort = new AbortController();
    const sendAbort = new AbortController();
    repo.writeInclude("beta");
    const gate = holdGit(t, repo.root);
    const list = tool.execute("cancel-list", projectList, listAbort.signal);
    let send: typeof list | undefined;
    let surviving: typeof list | undefined;
    try {
      const pid = await gate.ready();
      send = tool.execute(
        "cancel-send",
        { action: "send", to: "fixture-beta", message: "should not be sent" },
        sendAbort.signal,
      );
      surviving = tool.execute("keep-list", projectList);
      await setImmediate();
      listAbort.abort();
      sendAbort.abort();
      const [cancelledList, cancelledSend] = await Promise.all([list, send]);
      assert.equal(processGone(pid), false, "cancelled requests settled before Git released");
      assert.equal(cancelledList.isError, true);
      assert.equal(textAt(cancelledList.content), "Intercom action cancelled.");
      assert.equal(record(cancelledList.details)["reasonCode"], "cancelled");
      assert.equal(cancelledSend.isError, true);
      assert.equal(textAt(cancelledSend.content), "Send cancelled. Message not sent.");
      const receipt = record(cancelledSend.details);
      assert.equal(receipt["reasonCode"], "not_sent");
      assert.equal(receipt["accepted"], false);
      assert.equal(receipt["delivered"], false);
      assert.equal(receipt["deliveryUnknown"], false);

      gate.release();
      const fresh = textAt((await surviving).content);
      assert.match(fresh, /fixture-beta/u);
      assert.doesNotMatch(fresh, /fixture-alpha/u);
      assert.equal(gate.probes(), 1, "all three callers shared a single Git lookup");
      assert.equal(
        (await beta.listSessions()).find(({ id }) => id === registered.id)?.repoKey,
        projectKey("beta"),
      );
      assert.deepEqual(messages, []);
      const settled = repo.calls();
      await tool.execute("unchanged-list", projectList);
      assert.equal(repo.calls(), settled, "unchanged native lists do not spawn Git");
    } finally {
      gate.release();
      await Promise.allSettled([list, send, surviving]);
    }
  },
);

nodeTest(
  "an external list waiting on Git follows its peer to a new cwd",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    const nextCwd = join(repo.root, "moved");
    mkdirSync(nextCwd);
    await startBroker(t);
    const watcher = await observer(t, "alpha");
    const { peer, hook } = harnessPeer(t, "agy", repo.cwd);
    await peer.ensureConnected();
    repo.writeInclude("beta");
    const gate = holdGit(t, repo.root);
    const list = peer.executeTool({ action: "list", scope: "project" }, undefined);
    try {
      const pid = await gate.ready();
      hook(nextCwd);
      await waitFor(() => processGone(pid), "old checkout lookup exits on cwd change");
      assert.deepEqual(matchesProject(await list), { alpha: false, beta: false });
      const row = (await watcher.listSessions()).find(({ id }) => id === peer.peerId);
      assert.ok(row);
      assert.equal(row.cwd, nextCwd);
      assert.equal(row.repoKey, undefined);
      assert.notEqual(row.projectId, undefined, "new checkout resolved before list continued");
    } finally {
      gate.release();
      await list;
    }
  },
);

nodeTest(
  "bridge list cancellation leaves a shared Git lookup running, but closing the bridge stops it",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    const repo = checkout(t);
    await startBroker(t);
    const watcher = await observer(t);
    const bridge = bridgePeer(t, repo.cwd);
    assert.equal((await bridgeRow(bridge))["repoKey"], projectKey("alpha"));
    const firstGate = holdGit(t, repo.root);
    repo.writeInclude("beta");
    const abort = new AbortController();
    const canceled = assert.rejects(bridgeRow(bridge, abort.signal), /fixture cancel/u);
    let surviving: ReturnType<typeof bridgeRow> | undefined;
    try {
      const pid = await firstGate.ready();
      surviving = bridgeRow(bridge);
      abort.abort(new Error("fixture cancel"));
      await canceled;
      assert.equal(processGone(pid), false, "the shared lookup still runs after cancellation");
      firstGate.release();
      assert.equal((await surviving)["repoKey"], projectKey("beta"));
      assert.equal(firstGate.probes(), 1, "concurrent bridge lists share one Git lookup");
    } finally {
      firstGate.release();
      await Promise.allSettled([canceled, surviving]);
    }

    const closeGate = holdGit(t, repo.root);
    repo.writeInclude("gamma");
    const listing = assert.rejects(bridgeRow(bridge), /Test cleanup/u);
    try {
      const pid = await closeGate.ready();
      bridge.close(new Fault(410, "test_done", "Test cleanup."));
      assert.deepEqual(await bridge.settled(), { kind: "retired" });
      await listing;
      await waitFor(() => processGone(pid), "retired bridge Git lookup exits");
      assert.equal(
        (await watcher.listSessions()).some(({ id }) => id === bridgeId),
        false,
      );
    } finally {
      closeGate.release();
      await listing;
    }
  },
);
