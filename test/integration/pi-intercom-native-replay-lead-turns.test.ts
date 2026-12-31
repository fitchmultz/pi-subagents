import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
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
} from "../support/native-intercom-replay.ts";

const { root, fauxAssistantMessage, fauxToolCall, fixtureClient, makeSession } =
  await createNativeIntercomReplay();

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

for (const staysPublished of [true, false]) {
  nodeTest(
    `the next prompt ${staysPublished ? "reuses a still-published lead's pending roster" : "starts a fresh roster after withdrawal"}`,
    async (t) => {
      const cwd = path.join(root, `inflight-lead-${staysPublished}`);
      const witness = await activeLeadFixture(t, cwd);
      const nextPrompt = gate(t);
      let prompts = 0;
      const reader = await makeSession(t, `inflight-reader-${staysPublished}`, {
        cwd,
        config: { listTimeoutMs: 2_000 },
        ...(staysPublished && {
          fixtureFirst: true,
          configure(pi: ExtensionAPI) {
            pi.on("before_agent_start", () => {
              if (++prompts === 2) {
                setImmediate(nextPrompt.resolve);
              }
            });
            pi.on("agent_start", () => {
              pi.events.emit("pi-subagents:children-active", true);
            });
          },
        }),
      });
      const held = holdProjectLists(t, 1);
      const requests: string[] = [];
      const capture = (context: TranscriptContext) => {
        requests.push(leadContext(context));
        return fauxAssistantMessage("Done.");
      };
      reader.faux.setResponses([capture, capture]);
      await reader.session.prompt("Begin.");
      const release = await held.release(0);
      assert.equal(held.lists(), 1);
      if (staysPublished) {
        const id = nativePeerId(reader.session.sessionManager.getSessionId());
        assert.equal(
          (await witness.projectLeads(true))?.some((row) => row.id === id),
          true,
        );
        const run = reader.session.prompt("Begin.");
        await nextPrompt.promise;
        release();
        await run;
      } else {
        await reader.session.prompt("Begin.");
        release();
      }
      await executeIntercom(reader, { action: "list" });
      assert.equal(
        held.lists(),
        2,
        staysPublished ? "includes the witness's publication check" : "both prompts read a roster",
      );
      assert.doesNotMatch(requests[0] ?? "", /slow-overlap/u);
      assert.match(requests[1] ?? "", /slow-overlap.*theirs\.ts/u);
    },
  );
}
