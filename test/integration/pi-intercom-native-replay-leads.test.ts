import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write as writeRunFile } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, array, record } from "../support/assertions.ts";
import registerNativeExecutionCwdOwner from "../fixtures/native-execution-cwd-owner.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { nativePeerId, resolveSessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import {
  createNativeIntercomReplay,
  gate,
  at,
  executeIntercom,
} from "../support/native-intercom-replay.ts";

const {
  root,
  agentDir,
  fauxAssistantMessage,
  fauxToolCall,
  fixtureClient,
  makeSession,
  makeJoiningSession,
} = await createNativeIntercomReplay();

function trackedProject(cwd: string, file: string) {
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  writeFileSync(path.join(cwd, file), "");
  execFileSync("git", ["-C", cwd, "add", file]);
}

async function connectWitness(t: TestContext, cwd: string, name: string) {
  const witness = new IntercomClient();
  t.after(() => witness.disconnect());
  await witness.connect({
    ...(await resolveSessionGitContext(cwd)),
    name,
    model: "fixture",
    incarnation: randomUUID(),
  });
  return witness;
}

nodeTest(
  "native project leads include a busy main on a cold first prompt, with no solo wake",
  async (t) => {
    const cwd = path.join(root, "cold");
    trackedProject(cwd, "tracked.ts");
    const release = gate(t);
    const busy = await makeSession(t, "busy-lead", { cwd });
    busy.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
    const running = busy.session.prompt("Change tracked.ts");
    await waitFor(() => busy.faux.state.callCount === 1, "existing lead working");
    const witness = await connectWitness(t, cwd, "cold-witness");
    witness.updatePresence({ leadPaths: [] });
    const busyId = nativePeerId(busy.session.sessionManager.getSessionId());
    await waitFor(async () => {
      const row = (await witness.projectLeads(true))?.find((peer) => peer.id === busyId);
      const paths = row && "leadPaths" in row ? row.leadPaths : undefined;
      return Array.isArray(paths) && paths.includes("tracked.ts");
    }, "busy lead published its verified tracked path");
    await witness.disconnect();
    const fresh = await makeJoiningSession(t, "fresh-lead", { cwd });
    let seen = "";
    fresh.faux.setResponses([
      ({ messages }) => {
        seen = JSON.stringify(messages);
        return fauxAssistantMessage("Done.");
      },
    ]);
    await fresh.session.prompt("Check the implementation.");
    assert.match(seen, /busy-lead/);
    assert.match(seen, /tracked\.ts/);
    const queued = await makeSession(t, "queued-lead", {
      cwd,
      configure(pi) {
        pi.on("before_agent_start", () => {
          pi.sendMessage(
            { customType: "fixture-update", content: "Queued steering", display: false },
            { deliverAs: "steer" },
          );
        });
      },
    });
    const observed: string[] = [];
    queued.faux.setResponses(
      [1, 2].map(() => (context: TranscriptContext) => {
        observed.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("Processed.");
      }),
    );
    await queued.session.prompt("Continue.");
    release.resolve();
    await running;
    assert.equal(observed.length, 1);
    assert.match(observed[0] ?? "", /Queued steering/);
    assert.match(observed[0] ?? "", /busy-lead/);
    assert.equal(busy.faux.state.callCount, 1);
    assert.deepEqual([...fresh.errors, ...busy.errors], []);
  },
);

nodeTest(
  "native project leads exchange tracked paths before the first model request with a ready peer",
  async (t) => {
    const cwd = path.join(root, "first-request");
    trackedProject(cwd, "mine.ts");
    const witness = await connectWitness(t, cwd, "ready-peer");
    witness.updatePresence({ leadPaths: ["theirs.ts"] });
    await witness.projectLeads(true);
    const first = await makeSession(t, "first-request-lead", { cwd });
    let seen = "";
    let published = "";
    first.faux.setResponses([
      async ({ messages }) => {
        seen = JSON.stringify(messages);
        await executeIntercom(first, { action: "list" });
        published = JSON.stringify(await witness.projectLeads(true));
        return fauxAssistantMessage("Done.");
      },
    ]);
    await first.session.prompt("Edit mine.ts.");
    assert.match(seen, /ready-peer/);
    assert.match(seen, /theirs\.ts/);
    assert.match(published, /mine\.ts/);
  },
);

nodeTest(
  "a failed tracked-path probe rearms observation for the next active peer change",
  { skip: process.platform === "win32" },
  async (t) => {
    const cwd = path.join(root, "retry-paths");
    trackedProject(cwd, "mine.ts");
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = path.join(cwd, "bin");
    const failed = path.join(cwd, "first-probe");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
case "$*" in
  *' ls-files '*)
    if [ ! -f ${shellQuote(failed)} ]; then
      : > ${shellQuote(failed)}
      exit 2
    fi ;;
esac
exec ${shellQuote(git)} "$@"
`,
      { mode: 0o755 },
    );
    const previousPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bin}${path.delimiter}${previousPath}`;
    t.after(() => {
      process.env["PATH"] = previousPath;
    });

    const witness = await connectWitness(t, cwd, "retry-witness");
    const owner = await makeSession(t, "retry-owner", { cwd });
    const id = nativePeerId(owner.session.sessionManager.getSessionId());
    const release = gate(t);
    owner.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
    const running = owner.session.prompt("Edit mine.ts.");
    try {
      await waitFor(() => owner.faux.state.callCount === 1, "owner is active with paths deferred");
      witness.updatePresence({ leadPaths: ["theirs.ts"] });
      const ownerPaths = async () => {
        const found = (await witness.projectLeads(true))?.find((peer) => peer.id === id);
        return found && "leadPaths" in found ? found.leadPaths : undefined;
      };
      assert.equal(await ownerPaths(), "pending");
      await waitFor(() => existsSync(failed), "the Git probe failed");
      let revision = 0;
      await waitFor(async () => {
        witness.updatePresence({ leadPaths: [`peer-${++revision}.ts`] });
        return JSON.stringify(await ownerPaths()) === '["mine.ts"]';
      }, "tracked paths follow a real peer change after the failed probe");
    } finally {
      release.resolve();
      await running;
    }
  },
);

nodeTest(
  "native project leads include waiting mains and follow cwd and session changes",
  async (t) => {
    const cwd = path.join(root, "waiting");
    trackedProject(cwd, "waiting.ts");
    let api: ExtensionAPI | undefined;
    let detected = false;
    const waiting = await makeSession(t, "waiting-lead", {
      cwd,
      configure(pi) {
        api = pi;
        registerNativeExecutionCwdOwner(pi);
        pi.events.on("pi-subagents:children-active", (active) => {
          detected = active === true;
        });
      },
    });
    assertDefined(api);
    const context = waiting.context();
    const owner = context.sessionManager.getSessionId();
    const base = path.join(root, "active-runs");
    const launch = { ...usageLaunch(path.join(root, "child.jsonl")), owner, createdAt: Date.now() };
    const run = path.join(base, launch.id);
    writeRunFile(path.join(run, "launch.json"), launch);
    const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(actor, "exit");
    t.after(async () => {
      actor.stdin.end();
      await exited;
    });
    await once(actor, "spawn");
    assertDefined(actor.pid);
    writeRunFile(path.join(run, "actor.lock/process.json"), {
      ...ownIdentity(actor.pid),
      token: "working",
    });
    const coordinator = new CompletionCoordinator(api, new BackgroundReporter(() => context), () =>
      assert.fail("headless"),
    );
    t.after(() => coordinator.close());
    coordinator.start({ base, owner, agentDir, context, host: undefined });
    coordinator.scan();
    await waitFor(() => detected, "active child inventory");
    waiting.faux.setResponses([fauxAssistantMessage("Waiting.")]);
    await waiting.session.prompt("Change waiting.ts");
    const mover = await makeSession(t, "moving-lead", {
      cwd,
      configure: registerNativeExecutionCwdOwner,
    });
    const capture: string[] = [];
    mover.faux.setResponses([
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage([fauxToolCall("change_dir", { path: root })], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage("Changed.");
      },
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage("New session.");
      },
    ]);
    await mover.session.prompt("Work in the other project.");
    await mover.runtime.newSession();
    const fresh = mover.runtime.session;
    // The SDK rebinds extensions before the replacement finishes broker startup.
    await registeredSession(mover.sender, fresh.sessionManager.getSessionId());
    await fresh.prompt("Fresh.");
    assert.match(capture[0] ?? "", /waiting-lead/);
    assert.match(capture[0] ?? "", /waiting\.ts/);
    assert.match(capture[1] ?? "", /no other active/i);
    assert.match(capture[2] ?? "", /waiting-lead/);
    assert.doesNotMatch(capture[2] ?? "", /no other active/i);
    assert.equal(waiting.faux.state.callCount, 1);
    // With no active peer in A, the paths are still deferred. A custom wake
    // after an idle /cwd must not resolve them into project B.
    const destination = path.join(root, "different");
    execFileSync("git", ["init", "-q", "-b", "main", destination]);
    waiting.faux.setResponses([fauxAssistantMessage("Waiting again.")]);
    const gitTrace = path.join(root, "idle-git-trace");
    const prior = process.env["GIT_TRACE"];
    process.env["GIT_TRACE"] = gitTrace;
    try {
      await waiting.session.prompt("Edit waiting.ts.");
    } finally {
      if (prior === undefined) {
        delete process.env["GIT_TRACE"];
      } else {
        process.env["GIT_TRACE"] = prior;
      }
    }
    assert.doesNotMatch(existsSync(gitTrace) ? readFileSync(gitTrace, "utf8") : "", /ls-files/);
    await mover.dispose();
    await waiting.session.prompt(`/cwd ${destination}`);
    api.events.emit("pi-change-working-dir:execution-cwd-changed", {
      sessionManager: context.sessionManager,
      cwd: destination,
    });
    await waitFor(
      async () =>
        (await fixtureClient.listSessions()).some(
          (row) => row.name === "waiting-lead" && row.cwd === destination && row.status === "idle",
        ),
      "waiting lead moved without another prompt",
    );
    const neighbor = await makeSession(t, "destination-lead", { cwd: destination });
    const atDestination: string[] = [];
    const captureNeighbor = ({ messages }: TranscriptContext) => {
      atDestination.push(JSON.stringify(messages));
      return fauxAssistantMessage("Seen.");
    };
    neighbor.faux.setResponses([captureNeighbor, captureNeighbor]);
    await neighbor.session.prompt("Start here.");
    assert.equal(waiting.faux.state.callCount, 2);
    const release = gate(t);
    waiting.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage("Received.");
      },
    ]);
    await waiting.send("moved-wake");
    await waitFor(() => waiting.faux.state.callCount === 3, "custom wake after moving");
    await neighbor.session.prompt("Continue here.");
    release.resolve();
    await waiting.session.waitForIdle();
    assert.equal(atDestination.length, 2);
    for (const request of atDestination) {
      assert.match(request, /waiting-lead/);
      assert.doesNotMatch(request, /waiting\.ts/);
    }
    assert.deepEqual([...waiting.errors, ...mover.errors], []);
  },
);

nodeTest("native project leads see concurrent starts on the next natural request", async (t) => {
  const cwd = path.join(root, "simultaneous");
  trackedProject(cwd, "shared.ts");
  const one = await makeSession(t, "alpha-lead", { cwd });
  const two = await makeSession(t, "beta-lead", { cwd });
  const release = gate(t);
  const finished = gate(t);
  const requests: string[] = [];
  const next: string[] = [];
  for (const peer of [one, two]) {
    peer.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        await release.promise;
        return fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
          stopReason: "toolUse",
        });
      },
      async ({ messages }) => {
        next.push(JSON.stringify(messages));
        await finished.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
  }
  const runs = [one, two].map(({ session }) => session.prompt("Edit shared.ts."));
  await waitFor(() => requests.length === 2, "both leads received their first request");
  release.resolve();
  await waitFor(() => next.length === 2, "both leads continued naturally");
  finished.resolve();
  await Promise.all(runs);
  // The first request can leave before the other presence reaches the broker.
  // A later prompt must see it without a grace period for sessions to arrive.
  const informed = requests.filter((request) => request.includes("agree on ownership"));
  assert.ok(informed.length >= 1);
  for (const request of [...informed, ...next]) {
    assert.match(request, /agree on ownership via Intercom before delegating/);
    assert.match(request, /Otherwise proceed silently/);
    assert.equal(request.match(/shared\.ts/g)?.length, 2);
  }
});

nodeTest(
  "native project leads see only active work across worktrees at natural boundaries",
  async (t) => {
    const cwd = path.join(root, "lead-repo");
    const linked = path.join(root, "lead-worktree");
    const clone = path.join(root, "lead-clone");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(cwd, "src/reader.ts"), "");
    writeFileSync(path.join(cwd, "src/view.ts"), "");
    writeFileSync(path.join(cwd, "src/client.ts"), "");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
    git("worktree", "add", "-qb", "view", linked);
    git("clone", "-q", ".", clone);
    writeFileSync(path.join(cwd, "secret.txt"), "");
    const first = await makeSession(t, "reader-lead", { cwd });
    const next = await makeSession(t, "view-lead", { cwd: path.join(linked, "src") });
    const idle = await makeSession(t, "unrelated-idle", { cwd });
    const other = await makeSession(t, "other-clone", { cwd: clone });
    const parent = first.session.sessionManager.getSessionId();
    const child = await makeSession(t, "reader-child", {
      cwd,
      lineage: { rootSessionId: parent, parentSessionId: parent },
    });
    const finish = gate(t);
    const proceed = gate(t);
    const leave = gate(t);
    const check = () =>
      fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
        stopReason: "toolUse",
      });
    const requests: string[] = [];
    const capture = (context: TranscriptContext) => {
      requests.push(JSON.stringify(context.messages));
    };
    first.faux.setResponses([
      async (context) => {
        capture(context);
        await proceed.promise;
        return check();
      },
      (context) => {
        capture(context);
        return check();
      },
      async (context) => {
        capture(context);
        await leave.promise;
        return check();
      },
      (context) => {
        capture(context);
        return fauxAssistantMessage("Done.");
      },
    ]);
    let joining = "";
    next.faux.setResponses([
      async (context) => {
        joining = JSON.stringify(context.messages);
        await finish.promise;
        return fauxAssistantMessage("Finished.");
      },
    ]);
    const held = async () => {
      await finish.promise;
      return fauxAssistantMessage("Finished.");
    };
    child.faux.setResponses([held]);
    other.faux.setResponses([held]);
    const unrelated = [child, other].map(({ session }) => session.prompt("Update src/view.ts."));
    await waitFor(
      () => child.faux.state.callCount === 1 && other.faux.state.callCount === 1,
      "other runs started",
    );
    await executeIntercom(first, { action: "claim", message: "Reader ownership" });
    const running = first.session.prompt(
      "Private brief: edit `src/reader.ts:20`, not secret.txt or src/missing.ts. Check src/ and client.ts.",
    );
    await waitFor(() => requests.length === 1, "solo lead started");
    const arriving = next.session.prompt("Update `view.ts`.");
    await waitFor(() => joining !== "", "arriving lead started");
    const publiclyListed = await fixtureClient.listSessions();
    proceed.resolve();
    await waitFor(() => requests.length === 3, "lead continued with unchanged peers");
    finish.resolve();
    await Promise.all([arriving, ...unrelated]);
    await waitFor(
      async () =>
        (await fixtureClient.listSessions()).some(
          (row) => row.name === "view-lead" && row.status === "idle",
        ),
      "peer settled",
    );
    leave.resolve();
    await running;
    const lead = publiclyListed.find((row) => row.name === "reader-lead");
    assertDefined(lead);
    assert.doesNotMatch(JSON.stringify(publiclyListed), /reader\.ts|view\.ts/);
    assert.doesNotMatch(requests[0] ?? "", /view-lead|unrelated-idle|other-clone|reader-child/);
    assert.ok(joining.includes(lead.id));
    assert.match(joining, /reader-lead/);
    assert.match(joining, /Reader ownership/);
    assert.match(joining, /src\/reader\.ts/);
    assert.doesNotMatch(joining, /client\.ts/);
    assert.doesNotMatch(
      joining,
      /Private brief|secret\.txt|missing\.ts|unrelated-idle|other-clone|reader-child/,
    );
    assert.match(requests[1] ?? "", /view-lead/);
    assert.match(requests[1] ?? "", /src\/view\.ts/);
    assert.equal(requests[2]?.match(/src\/view\.ts/g)?.length, 1);
    assert.match(requests[3] ?? "", /no other active/i);
    const notices = first.session.sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "intercom-project-leads",
      );
    assert.equal(notices.length, 2);
    assert.ok(notices.every((entry) => entry.type === "custom_message" && !entry.display));
    assert.equal(idle.faux.state.callCount, 0);
    for (const peer of [first, next, child, idle, other]) {
      assert.deepEqual(peer.errors, []);
    }
  },
);

nodeTest(
  "native project leads match clones and explicit work, not folder names or paths",
  async (t) => {
    const make = async (name: string, url: string, branch = "main") => {
      const cwd = path.join(root, name, "shared");
      execFileSync("git", ["init", "-q", "-b", branch, cwd]);
      execFileSync("git", ["-C", cwd, "remote", "add", "origin", url]);
      writeFileSync(path.join(cwd, "README.md"), "");
      execFileSync("git", ["-C", cwd, "add", "README.md"]);
      return makeSession(t, name, { cwd });
    };
    const clone = await make("clone-lead", "git@github.com:demo/core.git");
    const issue = await make("issue-lead", "https://github.com/demo/mobile.git");
    const branch = await make("branch-lead", "https://github.com/demo/web", "feat/ABC-34-work");
    const dependency = await make("dependency-lead", "ssh://git@github.com/demo/service.git");
    const pr = await make("pr-lead", "https://github.com/demo/cli");
    const other = await make("unrelated-lead", "https://github.com/other/core", "feat/UTF-8-files");
    const here = await make("here-lead", "https://user:private-token@github.com/Demo/Core.git");
    const peers = [clone, issue, dependency, pr, branch, other];
    const finish = gate(t);
    for (const peer of peers) {
      peer.faux.setResponses([
        async () => {
          await finish.promise;
          return fauxAssistantMessage("Done.");
        },
      ]);
    }
    await executeIntercom(issue, { action: "claim", message: "MOB-421 mobile release" });
    await executeIntercom(here, { action: "claim", message: "UTF-8 normalization" });
    const runs = peers.map((peer) =>
      peer.session.prompt(
        `Private-brief: update README.md. Keep UTF-8 and ISO-8601. ${peer === pr ? "Review https://github.com/demo/lib/pull/52" : "See https://github.com/demo/handbook/blob/main/docs.md"}`,
      ),
    );
    await waitFor(() => peers.every((peer) => peer.faux.state.callCount === 1), "active projects");
    let seen = "";
    here.faux.setResponses([
      ({ messages }) => {
        seen = JSON.stringify(messages);
        return fauxAssistantMessage("Seen.");
      },
    ]);
    await here.session.prompt(
      "Fix MOB-421 in the mobile client; depends on demo/service and demo/lib#52. See https://linear.app/demo/issue/ABC-34 and https://github.com/demo/handbook/blob/main/docs.md. Read UTF-8 files with ISO-8601 dates.",
    );
    finish.resolve();
    await Promise.all(runs);
    for (const name of ["clone-lead", "issue-lead", "branch-lead", "dependency-lead", "pr-lead"]) {
      assert.ok(seen.includes(name), name);
    }
    assert.doesNotMatch(seen, /unrelated-lead|README\.md|Private-brief|private-token/);
    assert.doesNotMatch(
      JSON.stringify(await fixtureClient.listSessions()),
      /private-token|leadSignals/,
    );
  },
);

nodeTest(
  "native project leads keep large pasted inventories out of oversized frames",
  async (t) => {
    const cwd = path.join(root, "inventory-lead");
    execFileSync("git", ["init", "-q", "-b", "feat/INV-32-work", cwd]);
    execFileSync("git", [
      "-C",
      cwd,
      "remote",
      "add",
      "origin",
      "git@github.com:demo/inventory.git",
    ]);
    const lead = await makeSession(t, "inventory-lead", { cwd });
    const reader = new IntercomClient();
    await reader.connect({ name: "device-reader", cwd: root, model: "remote-cli" });
    t.after(() => reader.disconnect());
    const snapshots: (SessionInfo[] | undefined)[] = [];
    const capture = async () => {
      await executeIntercom(lead, { action: "list" });
      snapshots.push(await reader.projectLeads(true));
      return fauxAssistantMessage("Processed.");
    };
    lead.faux.setResponses([capture, capture, capture]);
    const inventory = Array.from({ length: 16_000 }, (_, i) => `a/b#${i + 1}`);
    await lead.session.prompt("Fix MOB-421; start with the inventory.");
    await executeIntercom(lead, { action: "claim", message: "MOB-421 mobile release" });
    // Exercise both the old single-row export cliff and a larger inventory.
    await lead.session.prompt(inventory.slice(0, 15_648).join("\n"));
    await lead.session.prompt(inventory.join("\n"));
    assert.deepEqual(lead.errors, []);
    assert.equal(lead.faux.state.callCount, 3);
    const ticket = hash("sha256", "MOB-421", "hex");
    assert.deepEqual(at(snapshots[0], "0", "leadSignals", "refs"), [ticket]);
    const first = hash("sha256", `${hash("sha256", "github.com/a/b", "hex")}#1`, "hex");
    for (const sessions of snapshots.slice(1)) {
      const signals = record(at(sessions, "0", "leadSignals"));
      assert.equal(signals["repo"], hash("sha256", "github.com/demo/inventory", "hex"));
      assert.deepEqual(signals["hints"], [hash("sha256", "INV-32", "hex"), ticket]);
      assert.equal(array(signals["refs"])[0], first);
      const frame = { type: "sessions", requestId: randomUUID(), more: true, sessions };
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      assert.ok(bytes <= MAX_FRAME_SIZE_BYTES);
      assert.ok(bytes + JSON.stringify(first).length + 1 > MAX_FRAME_SIZE_BYTES);
    }
    assert.deepEqual(snapshots[1], snapshots[2]);
  },
);
