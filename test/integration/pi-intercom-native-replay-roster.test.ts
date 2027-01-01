import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen, stripTerminalSequences } from "@earendil-works/pi-tui";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { renderCompactResult, renderIntercomCall } from "../../src/shared/compact-cards.ts";
import { record, textAt } from "../support/assertions.ts";
import { killIfPresent } from "../support/cleanup.ts";
import {
  createNativeIntercomReplay,
  executeIntercom,
  registeredTool,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import { connectPeer } from "../support/native-intercom-replay-tools.ts";
import { waitFor } from "../support/native-readiness.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fauxToolCall, makeSession } = fixture;
const { standInDevices } = createReplayDevices(fixture);
const ROSTER_REPO_KEY = hash("sha256", "example.com/team/roster", "hex");

for (const southIsChild of [false, true]) {
  nodeTest(
    `filtered roster previews both matching checkouts ${southIsChild ? "across main and child blocks" : "in the main block"}`,
    async (t) => {
      const owner = await makeSession(t, southIsChild ? "mixed-roster-owner" : "main-roster-owner");
      const parent = owner.session.sessionManager.getSessionId();
      await connectPeer(
        t,
        "/workspace/north/worktrees/release",
        { name: "Release review" },
        "aaaa1111-north",
      );
      await connectPeer(
        t,
        "/workspace/south/worktrees/release",
        {
          name: "Release review",
          ...(southIsChild ? { rootSessionId: parent, parentSessionId: parent } : {}),
        },
        "bbbb2222-south",
      );
      await connectPeer(t, "/workspace/other/worktrees/release", { name: "Unrelated" });
      const params = { action: "list", to: "release", children: southIsChild };
      const result = await executeIntercom(owner, params);
      const text = textAt(result.content);
      assert.match(text, /^\*\*Current session:\*\*/u);
      assert.match(text, /Other main sessions matching "release"/u);
      if (southIsChild) {
        assert.match(text, /Child sessions in your group matching "release" \(1 of 1\)/u);
      }
      assert.match(text, /\/workspace\/north\/worktrees\/release/u);
      assert.match(text, /\/workspace\/south\/worktrees\/release/u);
      assert.doesNotMatch(text, /Unrelated/u);

      initTheme("dark", false);
      const row = new ToolExecutionComponent(
        "intercom",
        "matching-checkouts",
        params,
        {},
        { renderCall: renderIntercomCall, renderResult: renderCompactResult },
        new TuiMainScreen(new ProcessTerminal()),
        root,
      );
      row.updateResult(
        { content: [{ type: "text", text }], details: result.details, isError: false },
        false,
      );
      const collapsed = row.render(52).map(stripTerminalSequences).join("\n");
      assert.match(collapsed, /2 peers listed/u);
      assert.match(collapsed, /aaaa1111 · north\/worktrees\/release/u);
      assert.match(collapsed, /bbbb2222 · south\/worktrees\/release/u);
      assert.doesNotMatch(collapsed, /Current session:|Unrelated/u);
      row.setExpanded(true);
      const expanded = row.render(120).map(stripTerminalSequences).join("\n");
      assert.match(expanded, /Current session:/u);
      assert.match(expanded, /\/workspace\/north\/worktrees\/release/u);
      assert.match(expanded, /\/workspace\/south\/worktrees\/release/u);
    },
  );
}

function gatedPid(dir: string, device = "gated"): number | undefined {
  const marker = path.join(dir, `${device}.pid`);
  if (!existsSync(marker)) {
    return undefined;
  }
  const pid = Number(readFileSync(marker, "utf8"));
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function gone(pid: number | undefined): boolean {
  if (pid === undefined) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
    return true;
  }
}

function stopGate(pid: number | undefined): void {
  if (pid !== undefined) {
    killIfPresent(pid, "SIGKILL");
  }
}

function rosterProject(name: string): string {
  const cwd = path.join(root, name);
  for (const args of [
    ["init", "-q", "-b", "main", cwd],
    ["-C", cwd, "remote", "add", "origin", "git@example.com:team/roster.git"],
  ]) {
    const result = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  return cwd;
}

nodeTest("native roster streams the complete scoped snapshot while a peer is gated", async (t) => {
  const devices = standInDevices(t);
  const cwd = rosterProject("project-roster");
  const owner = await makeSession(t, "roster-owner", {
    config: { device: "home", otherDevices: ["gated", "peer", "down", "quiet"] },
    cwd,
  });
  const matched = await connectPeer(t, "/a/remote/path", { name: "matching-clone" });
  await connectPeer(t, cwd, { name: "unrelated" });
  matched.updatePresence({ repoKey: ROSTER_REPO_KEY });
  await matched.listSessions();

  initTheme("dark", false);
  const params = { action: "list", scope: "project", device: "all", firstMatch: false } as const;
  const call = fauxToolCall("intercom", params);
  const row = new ToolExecutionComponent(
    "intercom",
    call.id,
    params,
    {},
    { renderCall: renderIntercomCall, renderResult: renderCompactResult },
    new TuiMainScreen(new ProcessTerminal()),
    cwd,
  );
  const snapshots: string[] = [];
  const collapsed: string[] = [];
  const finals: string[] = [];
  const unsubscribe = owner.session.subscribe((event) => {
    if (event.type === "tool_execution_update" && event.toolCallId === call.id) {
      const partial = record(event.partialResult);
      const text = textAt(partial["content"]);
      snapshots.push(text);
      row.updateResult(
        { content: [{ type: "text", text }], details: partial["details"], isError: false },
        true,
      );
      collapsed.push(row.render(120).map(stripTerminalSequences).join("\n"));
    }
    if (event.type === "tool_execution_end" && event.toolCallId === call.id) {
      finals.push(textAt(record(event.result)["content"]));
    }
  });
  t.after(unsubscribe);
  owner.faux.setResponses([
    fauxAssistantMessage([call], { stopReason: "toolUse" }),
    fauxAssistantMessage("Roster received."),
  ]);

  const release = path.join(devices.fixture, "gated.release");
  const turn = owner.session.prompt("List my project sessions on other devices.");
  try {
    await waitFor(() => gatedPid(devices.fixture) !== undefined, "gated SSH ready");
    await waitFor(
      () => snapshots.length === 3,
      "a scoped roster update before the gate opens",
      2_000,
    );
    const latest = snapshots.at(-1) ?? "";
    assert.match(latest, /3 of 4 finished \(1 pending\)/u);
    assert.match(latest, /matching-clone@peer/u);
    assert.match(latest, /\*\*down:\*\* unreachable/u);
    assert.match(latest, /Main sessions on quiet \(0\)/u);
    assert.match(latest, /\*\*Waiting for:\*\* gated$/u);
    assert.doesNotMatch(latest, /unrelated@peer|matching-clone@gated|\*\*gated:\*\*/u);
    assert.ok(
      collapsed.some(
        (frame) => frame.includes("pending") && frame.includes("Main sessions on peer"),
      ),
      `Compact renderer hid the available device: ${collapsed.join("\n")}`,
    );
    assert.equal(finals.length, 0);
  } finally {
    writeFileSync(release, "");
    try {
      await turn;
    } finally {
      stopGate(gatedPid(devices.fixture));
    }
  }

  const [result] = finals;
  assert.ok(result !== undefined);
  assert.match(
    result,
    /matching-clone@gated[\s\S]*matching-clone@peer[\s\S]*\*\*down:\*\* unreachable[\s\S]*Main sessions on quiet \(0\)/u,
  );
  assert.doesNotMatch(result, /pending|unrelated@/u);
  assert.deepEqual(
    owner.session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolCallId === call.id
          ? [textAt(entry.message.content)]
          : [],
      ),
    [result],
    "only the final roster is recorded in the native journal",
  );
  assert.equal(snapshots.length, 3, "no redundant update after the last of four devices finishes");
  assert.equal(existsSync(devices.quietRuntime), false);
  assert.ok(
    !devices.boots().includes(devices.quietRuntime),
    "cold empty peer starts no Node process",
  );
});

nodeTest(
  "the next native model request can pin a match before the last device replies",
  async (t) => {
    const devices = standInDevices(t);
    const cwd = rosterProject("project-first-match");
    const gates = ["gated-ready", "gated-last"];
    const owner = await makeSession(t, "first-match-owner", {
      config: {
        device: "home",
        otherDevices: [...gates, "peer", "down", "quiet"],
        listTimeoutMs: 20_000,
      },
      cwd,
    });
    const addPeer = (name: string, repoKey?: string) =>
      connectPeer(t, "/remote/path", {
        name,
        ...(repoKey === undefined ? {} : { repoKey }),
      });
    await addPeer("matching-clone");
    await addPeer("unrelated", ROSTER_REPO_KEY);
    const params = {
      action: "list",
      device: "all",
      scope: "project",
      to: "MATCHING",
      firstMatch: true,
    } as const;
    const call = fauxToolCall("intercom", params);
    const updates: string[] = [];
    const nextModelRosters: string[] = [];
    let finalDetails: unknown;
    let recipient: string;
    let deliveries = 0;
    t.after(
      owner.session.subscribe((event) => {
        if (event.type === "tool_execution_update" && event.toolCallId === call.id) {
          updates.push(textAt(record(event.partialResult)["content"]));
        }
        if (event.type === "tool_execution_end" && event.toolCallId === call.id) {
          finalDetails = record(event.result)["details"];
        }
      }),
    );
    owner.faux.setResponses([
      fauxAssistantMessage([call], { stopReason: "toolUse" }),
      ({ messages }) => {
        const roster = messages.find(
          (message) => message.role === "toolResult" && message.toolCallId === call.id,
        );
        assert.ok(roster?.role === "toolResult" && !roster.isError);
        const rosterText = textAt(roster.content);
        nextModelRosters.push(rosterText);
        assert.ok(rosterText.includes(`(${recipient})`), rosterText);
        return fauxAssistantMessage(
          [
            fauxToolCall("intercom", {
              action: "send",
              to: recipient,
              exact: true,
              message: "Found you.",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("Peer reached."),
    ]);
    const turn = owner.session.prompt("Find any matching project peer and message it.");
    try {
      await waitFor(
        () =>
          gates.every((gate) => gatedPid(devices.fixture, gate) !== undefined) &&
          updates.length === 3,
        "the two live gates and all earlier nonmatching, failed, and empty results",
      );
      const finalGate = gatedPid(devices.fixture, "gated-last");
      assert.ok(!gone(finalGate));
      assert.match(updates.at(-1) ?? "", /on peer matching "MATCHING" \(0 of 2\)/u);
      assert.equal(nextModelRosters.length, 0);

      const matching = await addPeer("matching-clone", ROSTER_REPO_KEY);
      const otherMatch = await addPeer("matching-clone", ROSTER_REPO_KEY);
      otherMatch.on("message", () => assert.fail("exact send reached the duplicate name"));
      matching.on("message", () => {
        deliveries++;
      });
      const id = matching.sessionId;
      assert.ok(id !== null && id !== "");
      recipient = `${id}@gated-ready`;
      writeFileSync(path.join(devices.fixture, "gated-ready.release"), "");
      await waitFor(
        () => nextModelRosters.length === 1 && deliveries === 1,
        "model result and exact delivery",
      );
      assert.ok(gone(finalGate), "the redundant SSH is gone before the model gets the result");
      const nextModelRoster = nextModelRosters[0] ?? "";
      assert.ok(nextModelRoster.includes(`(${otherMatch.sessionId ?? ""}@gated-ready)`));
      assert.match(nextModelRoster, /\*\*down:\*\* unreachable/u);
      assert.match(nextModelRoster, /on quiet \(0\)/u);
      assert.match(nextModelRoster, /Skipped devices.*gated-last/u);
      assert.doesNotMatch(nextModelRoster, /pending|timed out after|cancelled|unrelated@/u);
      assert.deepEqual(record(finalDetails)["skippedDevices"], ["gated-last"]);
      assert.equal(existsSync(path.join(devices.fixture, "gated-last.release")), false);
      assert.equal(updates.length, 3, "no progress after short-circuit");
    } finally {
      for (const gate of gates) {
        writeFileSync(path.join(devices.fixture, `${gate}.release`), "");
      }
      try {
        await turn;
      } finally {
        for (const gate of gates) {
          stopGate(gatedPid(devices.fixture, gate));
        }
      }
    }

    const noMatch = { ...params, to: "no-matching-name" };
    assert.deepEqual(
      await executeIntercom(owner, noMatch),
      await executeIntercom(owner, { ...noMatch, firstMatch: false }),
      "no match falls back to the ordinary exhaustive result",
    );
  },
);

nodeTest("In-flight device list cancellation is a tool error", async (t) => {
  const devices = standInDevices(t);
  const owner = await makeSession(t, "cancel-first-match", {
    config: { device: "home", otherDevices: ["gated"], listTimeoutMs: 20_000 },
  });
  const tool = registeredTool(owner.session, "intercom");
  const params = { action: "list", device: "all" };
  const preAborted = await tool.execute(
    "pre-aborted-first-match",
    { ...params, firstMatch: true },
    AbortSignal.abort(),
  );
  assert.deepEqual(preAborted, {
    isError: true,
    content: [{ type: "text", text: "Intercom action cancelled." }],
    details: { reasonCode: "cancelled" },
  });

  async function abortInFlight(firstMatch: boolean) {
    const caller = new AbortController();
    const result = tool.execute(
      `abort-list-${firstMatch}`,
      { ...params, firstMatch },
      caller.signal,
    );
    try {
      await waitFor(() => gatedPid(devices.fixture) !== undefined, "list SSH before caller abort");
      caller.abort();
      const cancelled = await result;
      assert.ok(gone(gatedPid(devices.fixture)));
      return cancelled;
    } finally {
      caller.abort();
      stopGate(gatedPid(devices.fixture));
      await result;
      rmSync(path.join(devices.fixture, "gated.pid"), { force: true });
    }
  }
  for (const firstMatch of [true, false]) {
    const cancelled = await abortInFlight(firstMatch);
    assert.equal(cancelled.isError, true);
    assert.match(textAt(cancelled.content), /cancelled before finishing:\*\* gated/u);
    assert.deepEqual(cancelled.details, {
      sessionCount: 0,
      reasonCode: "cancelled",
      cancelledDevices: ["gated"],
    });
  }
});

nodeTest("all-device SSH uses the configured deadline even beyond thirty seconds", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices(
    { device: "home", otherDevices: ["gated"], listTimeoutMs: 45_000 },
    false,
  );
  const thirtySeconds = new AbortController();
  const configured = new AbortController();
  const caller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 30_000 ? thirtySeconds.signal : configured.signal,
  );
  const result = remote.list("all", caller.signal);
  const release = path.join(devices.fixture, "gated.release");
  try {
    await waitFor(() => gatedPid(devices.fixture) !== undefined, "gated SSH ready");
    thirtySeconds.abort(new DOMException("Thirty seconds elapsed", "TimeoutError"));
    writeFileSync(release, "");
    const roster = await result;
    assert.ok("listings" in roster);
    const [gated] = roster.listings;
    assert.ok(gated !== undefined && "sessions" in gated, JSON.stringify(roster));
    assert.deepEqual(
      timeout.mock.calls.map((call) => call.arguments),
      [[45_000]],
    );
  } finally {
    stopGate(gatedPid(devices.fixture));
    await waitFor(() => gone(gatedPid(devices.fixture)), "gated SSH cleanup");
  }
});

nodeTest("recipient preflight retains the SSH deadline with a native caller signal", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices(
    { device: "home", otherDevices: ["handed"], listTimeoutMs: 45_000 },
    false,
  );
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  let settled = false;
  const result = remote
    .resolveBatch([{ device: "handed", name: "target" }], caller.signal)
    .then(
      () => undefined,
      (error: unknown) => error,
    )
    .finally(() => {
      settled = true;
    });
  const handed = path.join(devices.fixture, "handed");
  try {
    await waitFor(
      () => existsSync(handed) && readFileSync(handed, "utf8").includes('"command":"list"'),
      "SSH received the recipient preflight request",
    );
    deadline.abort(new DOMException("SSH deadline elapsed", "TimeoutError"));
    await waitFor(() => settled, "recipient preflight to end on its own SSH deadline", 1_500);
    assert.deepEqual(
      timeout.mock.calls.map((call) => call.arguments),
      [[30_000]],
    );
    const error = await result;
    assert.ok(error instanceof Error);
    assert.equal(error.message, "handed: not listed: ssh timed out");
    assert.equal(caller.signal.aborted, false);
  } finally {
    caller.abort();
    await result;
  }
});

nodeTest("caller cancellation stops list progress and reaps every stalled SSH", async (t) => {
  const devices = standInDevices(t);
  const gated = ["gated-a", "gated-b", "gated-c", "gated-d"];
  const remote = new RemoteDevices({ device: "home", otherDevices: [...gated, "quiet"] }, false);
  const controller = new AbortController();
  const updates: { readonly finished: readonly string[]; readonly pending: readonly string[] }[] =
    [];
  const result = remote.list("all", controller.signal, (rows, pending) => {
    updates.push({ finished: rows.map((row) => row.device), pending });
  });
  const pids = () => gated.map((device) => gatedPid(devices.fixture, device));
  try {
    await waitFor(
      () => pids().every((pid) => pid !== undefined) && updates.length > 0,
      "four stalled SSH processes and one published result",
    );
    assert.deepEqual(updates, [{ finished: ["quiet"], pending: gated }]);
    const running = pids();
    assert.ok(running.every((pid) => !gone(pid)));
    controller.abort();
    const roster = await result;
    assert.ok(running.every(gone), "all four stalled SSH processes were reaped");
    assert.ok("listings" in roster);
    assert.deepEqual(
      roster.listings.map((row) => [row.device, "failure" in row ? row.failure : row.sessions]),
      [["quiet", []]],
    );
    assert.deepEqual(roster.cancelledDevices, gated);
    assert.deepEqual(updates, [{ finished: ["quiet"], pending: gated }]);
  } finally {
    controller.abort();
    for (const pid of pids()) {
      stopGate(pid);
    }
    await result;
  }
});
