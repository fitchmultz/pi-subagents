import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import type { ReadonlyDeep as ReadonlyInput } from "type-fest";
import { Type } from "typebox";
import { waitFor } from "../support/native-readiness.ts";
import { assertDefined } from "../support/assertions.ts";
import registerNativeExecutionCwdOwner from "../fixtures/native-execution-cwd-owner.ts";
import {
  createNativeIntercomReplay,
  gate,
  at,
  executeIntercom,
  observedSession,
  failureOf,
} from "../support/native-intercom-replay.ts";

const { fauxAssistantMessage, fauxToolCall, fauxProvider, makeSession } =
  await createNativeIntercomReplay();

nodeTest("native session renaming after startup updates its broker target", async (t) => {
  const receiver = await makeSession(t, "rename-before");
  receiver.faux.setResponses([fauxAssistantMessage("Noted")]);
  const registered = observedSession(
    await receiver.sender.listSessions(),
    (peer) => peer.name === "rename-before",
  );
  receiver.session.setSessionName("rename-after");
  await waitFor(
    async () => (await receiver.sender.listSessions()).some((peer) => peer.name === "rename-after"),
    "renamed broker target",
  );
  const peers = await receiver.sender.listSessions();
  assert.equal(
    peers.find((peer) => peer.name === "rename-after")?.id,
    registered.id,
    "renaming retains the same registered owner",
  );
  assert.ok(!peers.some((peer) => peer.name === "rename-before"));
  const receipt = await receiver.sender.send("rename-after", {
    text: "Renamed target",
    messageId: "renamed-steer",
  });
  assert.equal(receipt.accepted, true);
  await waitFor(
    () => receiver.visible("renamed-steer").length === 1 && receiver.session.isIdle,
    "delivery under the updated name",
  );
  assert.equal(receiver.faux.state.callCount, 1);
  assert.deepEqual(receiver.errors, []);
});

nodeTest(
  "native lifecycle presence follows parallel tools, selected model and final settlement",
  async (t) => {
    const first = gate(t),
      second = gate(t);
    const started = new Set<string>();
    const lowLevelEnds: Array<ReadonlyInput<SessionInfo>> = [];
    const receiver = await makeSession(t, "lifecycle-presence", {
      configure(pi) {
        pi.on("agent_end", async () => {
          // Presence and observation use different sockets. Observe the last tool's
          // retirement in the broker while this handler still blocks final settlement.
          await waitFor(async () => {
            const peer = await presence();
            if (peer.status === "tool:second") {
              return false;
            }
            lowLevelEnds.push(peer);
            return true;
          }, "last tool completion presence before settlement");
        });
        for (const [name, release] of [
          ["first", first],
          ["second", second],
        ] as const) {
          pi.registerTool({
            name,
            label: name,
            description: "Native concurrent tool",
            parameters: Type.Object({}),
            async execute() {
              started.add(name);
              await release.promise;
              return { content: [{ type: "text", text: name }], details: {} };
            },
          });
        }
      },
    });
    const presence = async () =>
      observedSession(
        await receiver.sender.listSessions(),
        (peer) => peer.name === "lifecycle-presence",
      );
    assert.equal((await presence()).status, "idle");
    const alternate = fauxProvider({
      provider: "alternate-presence-model",
      models: [{ id: "alternate-model" }],
    });
    receiver.session.modelRuntime.registerNativeProvider(alternate.provider);
    await receiver.session.setModel(alternate.getModel());
    alternate.setResponses([
      fauxAssistantMessage([fauxToolCall("first", {}), fauxToolCall("second", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Both tools finished"),
    ]);
    await waitFor(
      async () => (await presence()).model === alternate.getModel().id,
      "selected model presence",
    );
    const running = receiver.session.prompt("Run both tools");
    await waitFor(() => started.size === 2, "parallel native tools");
    await waitFor(
      async () => (await presence()).status === "tool:first",
      "first active tool presence",
    );
    first.resolve();
    await waitFor(
      async () => (await presence()).status === "tool:second",
      "remaining active tool presence",
    );
    assert.equal(receiver.session.isIdle, false);
    second.resolve();
    await running;
    await waitFor(async () => (await presence()).status === "idle", "final idle presence");
    assert.equal(lowLevelEnds.length, 1);
    const [lowLevelEnd] = lowLevelEnds;
    assert.ok(lowLevelEnd !== undefined, "expected one low-level agent_end");
    assert.equal(lowLevelEnd.status, "thinking", "low-level agent_end is not final settlement");
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native list shows git repo/branch context and claim updates/clears workingOn without waking peers",
  async (t) => {
    const gitRoot = mkdtempSync(path.join(tmpdir(), "pi-intercom-visibility-"));
    t.after(() => {
      rmSync(gitRoot, { recursive: true, force: true });
    });
    const gitRepoDir = path.join(gitRoot, "alpha-repo");
    const detachedWorktree = path.join(gitRoot, "alpha-detached");
    const nonGitDir = path.join(gitRoot, "plain-workspace");
    mkdirSync(gitRepoDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    writeFileSync(path.join(gitRepoDir, "README.md"), "visibility test\n");
    execFileSync("git", ["init", "-q", "-b", "main", gitRepoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        gitRepoDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", gitRepoDir, "worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"],
      { stdio: "ignore" },
    );
    const shortSha = execFileSync("git", ["-C", gitRepoDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const branchPeer = await makeSession(t, "git-branch-peer", { cwd: gitRepoDir });
    const detachedPeer = await makeSession(t, "git-detached-peer", { cwd: detachedWorktree });
    const plainPeer = await makeSession(t, "plain-nongit-peer", { cwd: nonGitDir });
    const listAsPlain = async () =>
      (await executeIntercom(plainPeer, { action: "list" })).content[0]?.text ?? "";

    const initial = await listAsPlain();
    assert.match(initial, /• git-branch-peer \([^\n]+ · git: alpha-repo \(main\) \[/);
    assert.match(
      initial,
      new RegExp(`• git-detached-peer \\([^\\n]+ · git: alpha-repo \\(${shortSha}\\) \\[`),
    );
    assert.doesNotMatch(initial, /• plain-nongit-peer[^\n]* · git:/);

    // Set, update, and clear workingOn via claim without waking idle peers.
    const claimed = await executeIntercom(branchPeer, {
      action: "claim",
      message: "  PSA-203\n  session visibility  ",
    });
    assert.equal(claimed.content[0]?.text, "Updated workingOn claim: PSA-203 session visibility");
    assert.equal(at(claimed, "details", "workingOn"), "PSA-203 session visibility");
    await waitFor(
      async () => /working_on:PSA-203 session visibility \(\d+[smh]\)\]/.test(await listAsPlain()),
      "claimed workingOn with claim age visible in peer list",
    );
    assert.equal(plainPeer.faux.state.callCount, 0, "claim must not wake idle peers");
    assert.equal(detachedPeer.faux.state.callCount, 0, "claim must not wake idle peers");

    const boundary = "😀".repeat(128);
    const updated = await executeIntercom(branchPeer, {
      action: "claim",
      message: `  ${boundary}\n`,
    });
    assert.equal(updated.content[0]?.text, `Updated workingOn claim: ${boundary}`);
    const updatedPattern = new RegExp(`working_on:${boundary} \\(\\d+[smh]\\)\\]`);
    await waitFor(
      async () => updatedPattern.test(await listAsPlain()),
      "updated workingOn with claim age visible in peer list",
    );

    assert.match(
      (await failureOf(executeIntercom(branchPeer, { action: "claim", message: `x${boundary}` })))
        .message,
      /shorten.*256 UTF-16/i,
    );
    assert.match(await listAsPlain(), updatedPattern);

    const cleared = await executeIntercom(branchPeer, { action: "claim", message: "" });
    assert.equal(cleared.content[0]?.text, "Cleared workingOn claim.");
    assert.equal(at(cleared, "details", "workingOn"), null);
    await waitFor(
      async () => !(await listAsPlain()).includes("working_on:"),
      "cleared workingOn omitted from peer list",
    );
    assert.equal(plainPeer.faux.state.callCount, 0);

    // Disconnecting a peer clears its presence and workingOn claim automatically.
    await executeIntercom(detachedPeer, {
      action: "claim",
      message: "Temporary detached task",
    });
    await waitFor(
      async () => /working_on:Temporary detached task \(\d+[smh]\)\]/.test(await listAsPlain()),
      "detached peer workingOn with claim age visible before disconnect",
    );
    await detachedPeer.dispose();
    await waitFor(
      async () => !/• git-detached-peer \(/.test(await listAsPlain()),
      "disconnected peer and its workingOn claim removed from list",
    );
    assert.doesNotMatch(await listAsPlain(), /Temporary detached task/);

    // Branch switch refreshes gitBranch asynchronously when a turn settles.
    execFileSync("git", ["-C", gitRepoDir, "checkout", "-qb", "feat/switched"], {
      stdio: "ignore",
    });
    branchPeer.faux.setResponses([fauxAssistantMessage("Switched branches")]);
    await branchPeer.session.prompt("Acknowledge branch switch");
    await waitFor(
      async () => (await listAsPlain()).includes("· git: alpha-repo (feat/switched) ["),
      "refreshed gitBranch visible after agent_settled",
    );

    // Strict argument validation on claim.
    assert.match(
      (await failureOf(executeIntercom(branchPeer, { action: "claim" }))).message,
      /Missing 'message' parameter for action='claim'/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(branchPeer, {
            action: "claim",
            to: "plain-nongit-peer",
            message: "nope",
          }),
        )
      ).message,
      /'to' and 'attachments' are not valid for action='claim'/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(branchPeer, { action: "claim", scope: "project", message: "nope" }),
        )
      ).message,
      /'scope' is only valid for action='list' or action='status'/,
    );
    assert.deepEqual([...branchPeer.errors, ...detachedPeer.errors, ...plainPeer.errors], []);
  },
);

nodeTest(
  "intercom list scope=project tracks cwd, projectId, and git context across change_dir",
  { timeout: 60_000 },
  async (t) => {
    const gitRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-intercom-chdir-")));
    t.after(() => {
      rmSync(gitRoot, { recursive: true, force: true });
    });
    const gitRepoDir = path.join(gitRoot, "alpha-repo");
    const linkedWorktree = path.join(gitRoot, "alpha-worktree");
    const nonGitDir = path.join(gitRoot, "plain-workspace");
    const otherNonGitDir = path.join(gitRoot, "other-workspace");
    mkdirSync(gitRepoDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(otherNonGitDir, { recursive: true });
    writeFileSync(path.join(gitRepoDir, "README.md"), "change_dir scope test\n");
    execFileSync("git", ["init", "-q", "-b", "main", gitRepoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        gitRepoDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", gitRepoDir, "worktree", "add", "-q", "-b", "feat/linked", linkedWorktree],
      { stdio: "ignore" },
    );

    const repoPeer = await makeSession(t, "chdir-repo-peer", { cwd: gitRepoDir });
    const worktreePeer = await makeSession(t, "chdir-worktree-peer", { cwd: linkedWorktree });
    const unrelatedPeer = await makeSession(t, "chdir-unrelated-peer", { cwd: otherNonGitDir });
    let bus: ExtensionAPI["events"] | undefined;
    const mover = await makeSession(t, "chdir-mover", {
      cwd: nonGitDir,
      configure(pi) {
        bus = pi.events;
        registerNativeExecutionCwdOwner(pi);
      },
    });

    const projectList = async (peer: Awaited<ReturnType<typeof makeSession>>) =>
      (await executeIntercom(peer, { action: "list", scope: "project" })).content[0]?.text ?? "";

    const beforeSwitch = await projectList(mover);
    assert.ok(beforeSwitch.includes(nonGitDir));
    assert.doesNotMatch(beforeSwitch, /• chdir-repo-peer \(/);
    assert.doesNotMatch(beforeSwitch, /• chdir-worktree-peer \(/);
    assert.doesNotMatch(beforeSwitch, /• chdir-unrelated-peer \(/);

    // The command changes the idle directory owner; the observer alone drives discovery.
    assertDefined(bus);
    await mover.session.prompt(`/cwd ${linkedWorktree}`);
    const change = { sessionManager: mover.context().sessionManager, cwd: linkedWorktree };
    bus.emit("pi-change-working-dir:execution-cwd-changed", change);
    await waitFor(
      async () =>
        /• chdir-mover .*git: alpha-repo \(feat\/linked\)/.test(await projectList(worktreePeer)),
      "idle cwd event updates branch and project",
    );
    assert.equal(mover.faux.state.callCount, 0);

    // Switch directory into the Git repository via change_dir.
    mover.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("change_dir", { path: gitRepoDir })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Changed directory into alpha-repo."),
    ]);
    await mover.session.prompt("Enter alpha-repo");

    await waitFor(async () => {
      const listing = await projectList(repoPeer);
      return (
        listing.includes(`• chdir-mover (`) &&
        listing.includes(gitRepoDir) &&
        listing.includes("git: alpha-repo (main)")
      );
    }, "repo peer sees mover in project scope with updated cwd and git context");

    const inRepoList = await projectList(mover);
    assert.match(inRepoList, /• chdir-repo-peer \(/);
    assert.match(inRepoList, /• chdir-worktree-peer \(/);
    assert.doesNotMatch(inRepoList, /• chdir-unrelated-peer \(/);
    assert.ok(inRepoList.includes(gitRepoDir));
    assert.ok(inRepoList.includes("git: alpha-repo (main)"));
    assert.doesNotMatch(inRepoList, new RegExp(nonGitDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Switch back out to the non-Git directory and confirm project scope and git metadata clear.
    mover.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("change_dir", { path: nonGitDir })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Returned to plain workspace."),
    ]);
    await mover.session.prompt("Return to plain-workspace");

    await waitFor(async () => {
      const listing = await projectList(repoPeer);
      return !listing.includes("• chdir-mover (");
    }, "repo peer no longer matches mover in project scope after leaving repo");

    const afterLeave = await projectList(mover);
    assert.ok(afterLeave.includes(nonGitDir));
    assert.doesNotMatch(afterLeave, /git: alpha-repo/);
    assert.doesNotMatch(afterLeave, /• chdir-repo-peer \(/);
    assert.doesNotMatch(afterLeave, /• chdir-worktree-peer \(/);
    assert.deepEqual(
      [...repoPeer.errors, ...worktreePeer.errors, ...unrelatedPeer.errors, ...mover.errors],
      [],
    );
  },
);
