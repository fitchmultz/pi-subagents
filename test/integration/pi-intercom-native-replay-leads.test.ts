import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import type { ReadonlyDeep as ReadonlyInput } from "type-fest";
import { Type } from "typebox";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write as writeRunFile } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { waitFor } from "../support/native-readiness.ts";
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
  observedSession,
  failureOf,
} from "../support/native-intercom-replay.ts";

const {
  root,
  agentDir,
  fauxAssistantMessage,
  fauxToolCall,
  fauxProvider,
  fixtureClient,
  makeSession,
} = await createNativeIntercomReplay();

nodeTest(
  "native project leads include a busy main on a cold first prompt, with no solo wake",
  async (t) => {
    const cwd = path.join(root, "cold");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "tracked.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "tracked.ts"]);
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
    const fresh = await makeSession(t, "fresh-lead", { cwd, waitForRegistration: false });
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
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "mine.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "mine.ts"]);
    const witness = new IntercomClient();
    await witness.connect({
      ...(await resolveSessionGitContext(cwd)),
      name: "ready-peer",
      model: "fixture",
      incarnation: randomUUID(),
    });
    t.after(() => witness.disconnect());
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
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "mine.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "mine.ts"]);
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

    const witness = new IntercomClient();
    await witness.connect({
      ...(await resolveSessionGitContext(cwd)),
      name: "retry-witness",
      model: "fixture",
      incarnation: randomUUID(),
    });
    t.after(() => witness.disconnect());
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
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "waiting.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "waiting.ts"]);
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
    await mover.runtime.session.prompt("Fresh.");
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

for (const state of ["fast", "slow", "moved", "settling", "aborted", "replaced"] as const) {
  nodeTest(
    `native project leads scope a new prompt's ticket across cwd discovery (${state})`,
    { skip: process.platform === "win32" },
    async (t) => {
      const slow = state !== "fast";
      const initial = path.join(root, `initial-${state}`);
      const destination = path.join(root, `destination-${state}`);
      for (const cwd of [initial, destination]) {
        execFileSync("git", ["init", "-q", "-b", "main", cwd]);
        execFileSync("git", [
          "-C",
          cwd,
          "remote",
          "add",
          "origin",
          `https://github.com/demo/${path.basename(cwd)}`,
        ]);
      }
      const newRepo = hash("sha256", `github.com/demo/${path.basename(destination)}`, "hex");
      const ticket = hash("sha256", "MOB-421", "hex");
      let events: ExtensionAPI["events"] | undefined;
      const settling = Promise.withResolvers<boolean>();
      const finishSettlement = gate(t);
      const mover = await makeSession(t, "ticket-mover", {
        cwd: initial,
        fixtureFirst: state === "settling",
        configure(pi) {
          events = pi.events;
          registerNativeExecutionCwdOwner(pi);
          if (state === "settling") {
            pi.on("agent_settled", async (_event, ctx) => {
              settling.resolve(ctx.isIdle());
              await finishSettlement.promise;
            });
          }
        },
      });
      assertDefined(events);
      const bus = events;
      const move = async (cwd: string) => {
        await mover.session.prompt(`/cwd ${cwd}`);
        bus.emit("pi-change-working-dir:execution-cwd-changed", {
          sessionManager: mover.context().sessionManager,
          cwd,
        });
      };
      const id = nativePeerId(mover.session.sessionManager.getSessionId());
      const reader = new IntercomClient();
      await reader.connect({ name: "ticket-reader", cwd: root, model: "remote-cli" });
      t.after(() => reader.disconnect());
      const signals = async () => {
        const row = (await reader.projectLeads(true))?.find((peer) => peer.id === id);
        return row === undefined ? {} : record(at(row, "leadSignals"));
      };
      const bin = path.join(root, `discovery-bin-${state}`);
      const started = path.join(bin, "started");
      const resume = path.join(bin, "resume");
      if (slow) {
        const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        mkdirSync(bin);
        writeFileSync(
          path.join(bin, "git"),
          `#!/bin/sh
if [ "$2" = ${shellQuote(destination)} ] && [ "$3" = rev-parse ] && [ "$5" = --git-common-dir ]; then
  : > ${shellQuote(started)}
  while [ ! -f ${shellQuote(resume)} ]; do sleep 0.01; done
fi
exec ${shellQuote(git)} "$@"
`,
          { mode: 0o755 },
        );
        const previousPath = process.env["PATH"] ?? "";
        process.env["PATH"] = `${bin}${path.delimiter}${previousPath}`;
        t.after(() => {
          process.env["PATH"] = previousPath;
        });
      }
      await move(destination);
      bus.emit("pi-subagents:children-active", true);
      const finish = gate(t);
      const finishNext = gate(t);
      mover.faux.setResponses(
        [finish, finishNext].map((response) => async () => {
          await response.promise;
          return fauxAssistantMessage("Done.");
        }),
      );
      const running = mover.session.prompt("Fix MOB-421.");
      let next: Promise<void> | undefined;
      let stopping: Promise<void> | undefined;
      try {
        await waitFor(() => mover.faux.state.callCount === 1, "first model request");
        if (slow) {
          assert.ok(existsSync(started), "Git discovery started before the model request");
          assert.equal(
            (await fixtureClient.listSessions()).find((row) => row.id === id)?.cwd,
            initial,
            "the model request did not wait for Git discovery",
          );
          const earlyRefs = (await signals())["refs"];
          assert.ok(
            earlyRefs === undefined || !array(earlyRefs).includes(ticket),
            "the previous project has no new prompt ticket",
          );
          if (state === "moved") {
            // Switching away and back can happen before either Git refresh completes.
            await move(initial);
            await move(destination);
          } else if (state === "settling") {
            finish.resolve();
            assert.equal(await settling.promise, true);
          } else if (state === "aborted") {
            const signal = mover.context().signal;
            assertDefined(signal);
            stopping = mover.session.abort();
            await waitFor(() => signal.aborted, "native cancellation");
            assert.equal(
              mover.context().isIdle(),
              false,
              "the cancelled provider is still unwinding",
            );
          } else if (state === "replaced") {
            finish.resolve();
            await running;
            next = mover.session.prompt("Fix MOB-422.");
            await waitFor(() => mover.faux.state.callCount === 2, "replacement model request");
          }
          writeFileSync(resume, "");
        }
        await waitFor(
          async () => (await signals())["repo"] === newRepo,
          "new repository publication",
        );
        const expected = state === "replaced" ? [hash("sha256", "MOB-422", "hex")] : [];
        if (state === "fast" || state === "slow") {
          expected.push(ticket);
        }
        assert.deepEqual((await signals())["refs"], expected);
        if (state === "fast") {
          finish.resolve();
          await running;
          assert.deepEqual(
            (await signals())["refs"],
            [ticket],
            "a waiting lead keeps its bound ticket",
          );
          await mover.session.compact();
          assert.deepEqual((await signals())["refs"], [], "manual compaction clears the ticket");
        }
      } finally {
        if (slow) {
          writeFileSync(resume, "");
        }
        finish.resolve();
        finishNext.resolve();
        finishSettlement.resolve();
        await running;
        await stopping;
        await next;
      }
    },
  );
}

nodeTest(
  "native project leads retry a failed snapshot only on the next continuing turn",
  async (t) => {
    const cwd = path.join(root, "retry-leads");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    const lead = await makeSession(t, "retrying-lead", { cwd });
    const peer = await makeSession(t, "arriving-lead", { cwd });
    const finish = gate(t);
    peer.faux.setResponses([
      async () => {
        await finish.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
    const check = () =>
      fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
        stopReason: "toolUse",
      });
    const requests: string[] = [];
    let queries = 0;
    let arriving: Promise<void> | undefined;
    lead.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        arriving = peer.session.prompt("Begin.");
        await waitFor(() => peer.faux.state.callCount === 1, "new lead active");
        await executeIntercom(peer, { action: "list" });
        const original: unknown = Reflect.get(net.Socket.prototype, "write");
        assert.ok(typeof original === "function");
        t.mock.method(
          net.Socket.prototype,
          "write",
          function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
            const chunk = args[0];
            if (
              Buffer.isBuffer(chunk) &&
              chunk.subarray(4).toString().includes('"projectLeads":true')
            ) {
              queries++;
              if (queries === 1) {
                throw new Error("Transient project list failure");
              }
            }
            const result: unknown = Reflect.apply(original, this, args);
            return result === true;
          },
        );
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return fauxAssistantMessage("Done.");
      },
    ]);
    await lead.session.prompt("Begin.");
    finish.resolve();
    await arriving;
    assert.equal(queries, 2);
    assert.equal(requests.length, 4);
    assert.doesNotMatch(requests[0] ?? "", /agree on ownership/);
    assert.doesNotMatch(requests[1] ?? "", /agree on ownership/);
    assert.match(requests[2] ?? "", /agree on ownership/);
    assert.equal(requests[3]?.match(/agree on ownership/g)?.length, 1);
    assert.deepEqual([...lead.errors, ...peer.errors], []);
  },
);

function holdProjectLists(t: TestContext, count: number) {
  const held = Array.from({ length: count }, () => Promise.withResolvers<() => void>());
  let lists = 0;
  const original: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.ok(typeof original === "function");
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (Buffer.isBuffer(chunk) && chunk.subarray(4).toString().includes('"projectLeads":true')) {
        const frame = held[lists++];
        if (frame) {
          frame.resolve(() => {
            Reflect.apply(original, this, args);
          });
          return true;
        }
      }
      return Reflect.apply(original, this, args) === true;
    },
  );
  return {
    lists: () => lists,
    async release(index: number) {
      const frame = held[index];
      assertDefined(frame);
      return await frame.promise;
    },
  };
}

async function activeLeadFixture(t: TestContext, cwd: string): Promise<IntercomClient> {
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  const witness = new IntercomClient();
  t.after(() => witness.disconnect());
  await witness.connect({
    ...(await resolveSessionGitContext(cwd)),
    name: "slow-overlap",
    model: "fixture",
    incarnation: randomUUID(),
  });
  witness.updatePresence({ leadPaths: ["theirs.ts"] });
  await witness.listSessions();
  return witness;
}

function leadContext({ messages }: TranscriptContext): string {
  return JSON.stringify(messages.filter((message) => message.role !== "toolResult"));
}

function originCheckout(cwd: string, repo: string): void {
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", originUrl(repo)]);
}

function originUrl(repo: string): string {
  return `https://example.invalid/fixture/${repo}.git`;
}

async function originLead(t: TestContext, cwd: string, name: string) {
  const git = await resolveSessionGitContext(cwd);
  assertDefined(git.repoKey);
  const client = new IntercomClient();
  t.after(() => client.disconnect());
  await client.connect({ ...git, name, model: "fixture", incarnation: randomUUID() });
  const publish = (repo: string, leadPaths: string[] = []) =>
    client.updatePresence({ leadPaths, leadSignals: { repo, refs: [], dependencies: [] } });
  const names = async (force = false) => (await client.projectLeads(force))?.map((row) => row.name);
  publish(git.repoKey);
  await client.listSessions();
  return { client, git, publish, names };
}

nodeTest("broker invalidates the owner when its active lead changes origin", async (t) => {
  for (const name of ["owner", "old-origin-lead", "new-origin-lead"]) {
    originCheckout(path.join(root, name), name === "new-origin-lead" ? "new" : "old");
  }
  const cwd = path.join(root, "owner");
  const owner = await originLead(t, cwd, "owner");
  const old = await originLead(t, path.join(root, "old-origin-lead"), "old-origin-lead");
  const next = await originLead(t, path.join(root, "new-origin-lead"), "new-origin-lead");
  assert.deepEqual(await owner.names(true), ["old-origin-lead"]);
  assert.deepEqual(await old.names(true), ["owner"]);
  assert.deepEqual(await next.names(true), []);

  execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", originUrl("new")]);
  const after = await resolveSessionGitContext(cwd);
  assertDefined(after.repoKey);
  assert.notEqual(after.repoKey, owner.git.repoKey);
  assert.equal(after.projectId, owner.git.projectId);
  assert.equal(after.gitBranch, owner.git.gitBranch);

  // Git presence arrives before the published matching signals on the same connection.
  owner.client.updatePresence({ repoKey: after.repoKey });
  await owner.client.listSessions();
  assert.equal(owner.client.hasProjectLeadChanges, false);
  owner.publish(after.repoKey);
  await owner.client.listSessions();
  await waitFor(
    () => old.client.hasProjectLeadChanges && next.client.hasProjectLeadChanges,
    "invalidations on both matching peer connections",
  );
  assert.deepEqual(await old.names(), []);
  assert.deepEqual(await next.names(), ["owner"]);
  assert.deepEqual(await owner.names(), ["new-origin-lead"]);

  // Republishing paths or switching transports for the same origin keeps the owner's roster.
  execFileSync("git", [
    "-C",
    cwd,
    "remote",
    "set-url",
    "origin",
    "git@example.invalid:fixture/new.git",
  ]);
  const equivalent = await resolveSessionGitContext(cwd);
  assert.equal(equivalent.repoKey, after.repoKey);
  owner.publish(after.repoKey, ["tracked.ts"]);
  await owner.client.listSessions();
  assert.equal(owner.client.hasProjectLeadChanges, false);
});

function holdFirstProjectReply(t: TestContext) {
  const held: Buffer[] = [];
  let isReader: ((socket: net.Socket) => boolean) | undefined;
  let replay: ((chunks: Buffer[]) => void) | undefined;
  let release: (() => void) | undefined;
  t.after(() => release?.());
  const original: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.ok(typeof original === "function");
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (Buffer.isBuffer(chunk) && chunk.includes('"projectLeads":true')) {
        if (!isReader) {
          isReader = (socket) => socket === this;
          const emit = this.emit.bind(this);
          let released = false;
          t.mock.method(this, "emit", (event: string | symbol, ...values: unknown[]) => {
            if (!released && event === "data" && Buffer.isBuffer(values[0])) {
              held.push(values[0]);
              return true;
            }
            return Reflect.apply(emit, this, [event, ...values]) === true;
          });
          replay = (chunks) => {
            for (const data of chunks) {
              emit("data", data);
            }
          };
          release = () => {
            released = true;
            replay?.(held.splice(0));
          };
        } else if (isReader(this)) {
          // Let the replacement roster finish once the continuing turn asks for it.
          release?.();
        }
      }
      return Reflect.apply(original, this, args) === true;
    },
  );
  return {
    text: () => Buffer.concat(held).toString(),
    take() {
      const chunks = held.splice(0);
      return () => replay?.(chunks);
    },
    release: () => release?.(),
  };
}

for (const inFlight of [false, true]) {
  nodeTest(
    `native lead turn refreshes after an origin change (${inFlight ? "in flight" : "cached"})`,
    async (t) => {
      const cwd = path.join(root, `origin-reader-${inFlight}`);
      const oldCwd = path.join(root, `origin-peer-old-${inFlight}`);
      const nextCwd = path.join(root, `origin-peer-new-${inFlight}`);
      originCheckout(cwd, "old");
      originCheckout(oldCwd, "old");
      originCheckout(nextCwd, "new");
      await originLead(t, oldCwd, "old-origin-lead");
      const next = await originLead(t, nextCwd, "new-origin-lead");
      const reader = await makeSession(t, "origin-reader", {
        cwd,
        config: { listTimeoutMs: 5_000 },
      });
      const held = inFlight ? holdFirstProjectReply(t) : undefined;
      const notices = ({ messages }: TranscriptContext) =>
        messages
          .filter((message) => message.role === "user")
          .map((message) => JSON.stringify(message.content))
          .filter((content) => content.includes("Other active Pi mains"));
      const seen: string[][] = [];
      reader.faux.setResponses([
        async (context) => {
          seen.push(notices(context));
          if (held) {
            await waitFor(() => {
              const reply = held.text();
              return (
                reply.includes("old-origin-lead") && reply.includes('"more":false,"sessions":[]}')
              );
            }, "complete old roster from the broker");
          }
          const deliverOld = held?.take();
          execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", originUrl("new")]);
          // Refresh Git through the real tool without changing the empty claim or reading a roster.
          const refresh = { action: "claim", message: "" };
          assert.equal((await executeIntercom(reader, refresh)).isError, false);
          await waitFor(
            async () => (await next.names(true))?.includes("origin-reader") === true,
            "reader's new matching scope at the broker",
          );
          // Release the old result before the owner's change notification arrives.
          deliverOld?.();
          return fauxAssistantMessage([fauxToolCall("intercom", refresh)], {
            stopReason: "toolUse",
          });
        },
        (context) => {
          seen.push(notices(context));
          held?.release();
          return fauxAssistantMessage("Done.");
        },
      ]);
      await reader.session.prompt("Begin.");
      assert.deepEqual(reader.errors, []);
      assert.equal(seen.length, 2);
      if (inFlight) {
        assert.deepEqual(seen[0], []);
        assert.doesNotMatch(seen[1]?.join("\n") ?? "", /old-origin-lead/u);
      } else {
        assert.match(seen[0]?.at(-1) ?? "", /old-origin-lead/u);
      }
      assert.match(seen[1]?.at(-1) ?? "", /new-origin-lead/u);
      assert.doesNotMatch(seen[1]?.at(-1) ?? "", /old-origin-lead/u);
    },
  );
}

nodeTest(
  "native lead turns recheck a retained roster after an ordinary tool edits origin",
  async (t) => {
    const cwd = path.join(root, "origin-tool-reader");
    const oldCwd = path.join(root, "origin-tool-old");
    const nextCwd = path.join(root, "origin-tool-new");
    originCheckout(cwd, "old");
    originCheckout(oldCwd, "old");
    originCheckout(nextCwd, "new");
    await originLead(t, oldCwd, "old-origin-lead");
    await originLead(t, nextCwd, "new-origin-lead");
    let deliverOld: (() => void) | undefined;
    const reader = await makeSession(t, "origin-tool-reader", {
      cwd,
      config: { listTimeoutMs: 5_000 },
      configure(pi) {
        pi.registerTool({
          name: "swap_origin",
          label: "Swap origin",
          description: "Change the fixture repository origin",
          parameters: Type.Object({}),
          async execute() {
            execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", originUrl("new")]);
            assertDefined(deliverOld);
            deliverOld();
            await nextTurn();
            return { content: [{ type: "text", text: "Origin changed." }], details: null };
          },
        });
      },
    });
    const held = holdFirstProjectReply(t);
    const seen: string[] = [];
    reader.faux.setResponses([
      async (context) => {
        seen.push(leadContext(context));
        await waitFor(() => {
          const reply = held.text();
          return reply.includes("old-origin-lead") && reply.includes('"more":false,"sessions":[]}');
        }, "old-origin roster held past the first model observation");
        deliverOld = held.take();
        return fauxAssistantMessage([fauxToolCall("swap_origin", {})], { stopReason: "toolUse" });
      },
      (context) => {
        seen.push(leadContext(context));
        return fauxAssistantMessage("Done.");
      },
    ]);
    await reader.session.prompt("Begin.");
    assert.deepEqual(reader.errors, []);
    assert.equal(seen.length, 2);
    assert.doesNotMatch(seen[0] ?? "", /old-origin-lead|new-origin-lead/u);
    assert.doesNotMatch(seen[1] ?? "", /old-origin-lead/u);
    assert.match(seen[1] ?? "", /new-origin-lead/u);
  },
);

for (const listTimeoutMs of [2_000, 75]) {
  nodeTest(
    `native project leads respect ${listTimeoutMs}ms RPC timeout independently of the prompt`,
    async (t) => {
      const cwd = path.join(root, `delayed-leads-${listTimeoutMs}`);
      const witness = await activeLeadFixture(t, cwd);
      const reader = await makeSession(t, "reader", { cwd, config: { listTimeoutMs } });
      const held = holdProjectLists(t, 1);
      const counts: number[] = [];
      const requests: string[] = [];
      const check = () =>
        fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
          stopReason: "toolUse",
        });
      const short = listTimeoutMs < 500;
      const note = (context: TranscriptContext) => {
        counts.push(held.lists());
        requests.push(leadContext(context));
      };
      reader.faux.setResponses([
        async (context) => {
          note(context);
          if (short) {
            // The expired frame still reaches the real broker. Its reply must not be installed.
            (await held.release(0))();
            await executeIntercom(reader, { action: "list" });
            witness.updatePresence({ leadPaths: null });
            await witness.listSessions();
          }
          return check();
        },
        ...Array.from({ length: 3 }, () => (context: TranscriptContext) => {
          note(context);
          return check();
        }),
        async (context) => {
          note(context);
          if (!short) {
            (await held.release(0))();
            await executeIntercom(reader, { action: "list" });
          }
          return check();
        },
        (context) => {
          note(context);
          return fauxAssistantMessage("Done.");
        },
      ]);
      const run = reader.session.prompt("Begin.");
      await held.release(0);
      await waitFor(
        () => requests.length >= 1,
        "model starts while the lead list is still held",
        short ? 350 : 1_200,
      );
      await run;
      assert.deepEqual(counts, short ? [1, 2, 2, 2, 2, 2] : [1, 1, 1, 1, 1, 1]);
      assert.doesNotMatch(requests[0] ?? "", /slow-overlap/u);
      if (short) {
        assert.doesNotMatch(requests.at(-1) ?? "", /slow-overlap/u);
      } else {
        assert.doesNotMatch(requests.at(-2) ?? "", /slow-overlap/u);
        assert.match(requests.at(-1) ?? "", /slow-overlap.*theirs\.ts/u);
      }
    },
  );
}

for (const completion of ["settled", "aborted", "replaced"] as const) {
  nodeTest(`a late lead cue stays scoped when its run is ${completion}`, async (t) => {
    const cwd = path.join(root, `settled-leads-${completion}`);
    await activeLeadFixture(t, cwd);
    const reader = await makeSession(t, "waiting-reader", {
      cwd,
      config: { listTimeoutMs: 2_000 },
      configure(pi) {
        pi.on("agent_start", () => {
          pi.events.emit("pi-subagents:children-active", true);
        });
      },
    });
    const held = holdProjectLists(t, 2);
    const started = gate(t);
    const finish = gate(t);
    const next = Promise.withResolvers<string>();
    reader.faux.setResponses([
      async () => {
        started.resolve();
        await finish.promise;
        return fauxAssistantMessage("Done.");
      },
      (context) => {
        next.resolve(leadContext(context));
        return fauxAssistantMessage("Done.");
      },
    ]);
    const run = reader.session.prompt("Begin.");
    const release = await held.release(0);
    await started.promise;
    const stopping = completion === "aborted" ? reader.session.abort() : undefined;
    finish.resolve();
    await stopping;
    await run;
    release();
    await executeIntercom(reader, { action: "list" });
    if (completion === "replaced") {
      await reader.runtime.newSession();
    }
    await reader.runtime.session.prompt("Begin.");
    if (completion === "settled") {
      assert.match(await next.promise, /slow-overlap.*theirs\.ts/u);
    } else {
      assert.equal(held.lists(), 2);
      assert.doesNotMatch(await next.promise, /slow-overlap/u);
    }
  });
}

for (const hadChildren of [false, true]) {
  nodeTest(
    `withdrawn lead refreshes after ${hadChildren ? "its last child ends" : "settling without children"}`,
    async (t) => {
      const cwd = path.join(root, `withdrawn-lead-${hadChildren}`);
      const witness = await activeLeadFixture(t, cwd);
      let endChildren: (() => void) | undefined;
      const reader = await makeSession(t, "withdrawn-reader", {
        cwd,
        config: { listTimeoutMs: 2_000 },
        configure(pi) {
          if (hadChildren) {
            pi.on("agent_start", () => {
              pi.events.emit("pi-subagents:children-active", true);
            });
            endChildren = () => pi.events.emit("pi-subagents:children-active", false);
          }
        },
      });
      const id = nativePeerId(reader.session.sessionManager.getSessionId());
      const held = holdProjectLists(t, 1);
      const seen: string[] = [];
      reader.faux.setResponses([
        async (context) => {
          seen.push(leadContext(context));
          (await held.release(0))();
          await executeIntercom(reader, { action: "list" });
          assert.equal(
            (await witness.projectLeads(true))?.some((row) => row.id === id),
            true,
          );
          return fauxAssistantMessage("Done.");
        },
        (context) => {
          seen.push(leadContext(context));
          return fauxAssistantMessage("Done.");
        },
      ]);
      await reader.session.prompt("Begin.");
      endChildren?.();
      await executeIntercom(reader, { action: "list" });
      assert.equal(
        (await witness.projectLeads(true))?.some((row) => row.id === id),
        false,
        "the reader withdrew before its peer changed",
      );
      witness.updatePresence({ leadPaths: null });
      witness.updatePresence({ name: "fresh-overlap", leadPaths: ["now.ts"] });
      await witness.listSessions();
      await reader.session.prompt("Begin.");
      assert.doesNotMatch(seen[0] ?? "", /slow-overlap/u);
      assert.doesNotMatch(seen[1] ?? "", /slow-overlap/u);
      assert.match(seen[1] ?? "", /fresh-overlap.*now\.ts/u);
    },
  );
}

nodeTest("a still-published lead can observe its pending roster on the next prompt", async (t) => {
  const cwd = path.join(root, "published-inflight-lead");
  const witness = await activeLeadFixture(t, cwd);
  const nextPrompt = gate(t);
  let prompts = 0;
  const reader = await makeSession(t, "published-inflight-reader", {
    cwd,
    config: { listTimeoutMs: 2_000 },
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", () => {
        if (++prompts === 2) {
          setImmediate(nextPrompt.resolve);
        }
      });
      pi.on("agent_start", () => {
        pi.events.emit("pi-subagents:children-active", true);
      });
    },
  });
  const held = holdProjectLists(t, 1);
  const requests: string[] = [];
  reader.faux.setResponses(
    [1, 2].map(() => (context: TranscriptContext) => {
      requests.push(leadContext(context));
      return fauxAssistantMessage("Done.");
    }),
  );
  await reader.session.prompt("Begin.");
  const release = await held.release(0);
  assert.equal(held.lists(), 1);
  const id = nativePeerId(reader.session.sessionManager.getSessionId());
  assert.equal(
    (await witness.projectLeads(true))?.some((row) => row.id === id),
    true,
  );
  const run = reader.session.prompt("Begin.");
  await nextPrompt.promise;
  release();
  await run;
  await executeIntercom(reader, { action: "list" });
  assert.equal(held.lists(), 2, "one reader RPC plus the witness's publication check");
  assert.doesNotMatch(requests[0] ?? "", /slow-overlap/u);
  assert.match(requests[1] ?? "", /slow-overlap.*theirs\.ts/u);
});

nodeTest("a withdrawn lead does not share an unfinished roster with its next prompt", async (t) => {
  const cwd = path.join(root, "withdrawn-inflight-lead");
  await activeLeadFixture(t, cwd);
  const reader = await makeSession(t, "withdrawn-inflight-reader", {
    cwd,
    config: { listTimeoutMs: 2_000 },
  });
  const held = holdProjectLists(t, 1);
  const seen = Promise.withResolvers<string>();
  reader.faux.setResponses([
    fauxAssistantMessage("Done."),
    (context) => {
      seen.resolve(leadContext(context));
      return fauxAssistantMessage("Done.");
    },
  ]);
  await reader.session.prompt("Begin.");
  const release = await held.release(0);
  await reader.session.prompt("Begin.");
  release();
  await executeIntercom(reader, { action: "list" });
  assert.equal(held.lists(), 2);
  assert.match(await seen.promise, /slow-overlap.*theirs\.ts/u);
});

nodeTest("native project leads see concurrent starts on the next natural request", async (t) => {
  const cwd = path.join(root, "simultaneous");
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  writeFileSync(path.join(cwd, "shared.ts"), "");
  execFileSync("git", ["-C", cwd, "add", "shared.ts"]);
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
