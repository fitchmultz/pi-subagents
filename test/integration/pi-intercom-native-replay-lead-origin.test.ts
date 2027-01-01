import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isRecord } from "../../src/shared/unknown.ts";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import { waitFor } from "../support/native-readiness.ts";
import { assertDefined } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { resolveSessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import { createNativeIntercomReplay, executeIntercom } from "../support/native-intercom-replay.ts";

const { root, fauxAssistantMessage, fauxToolCall, makeSession } =
  await createNativeIntercomReplay();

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

async function otherOrigins(t: TestContext, prefix: string) {
  const old = path.join(root, `${prefix}-old`);
  const next = path.join(root, `${prefix}-new`);
  originCheckout(old, "old");
  originCheckout(next, "new");
  return {
    old: await originLead(t, old, "old-origin-lead"),
    next: await originLead(t, next, "new-origin-lead"),
  };
}

nodeTest("broker invalidates the owner when its active lead changes origin", async (t) => {
  const cwd = path.join(root, "owner");
  originCheckout(cwd, "old");
  const owner = await originLead(t, cwd, "owner");
  const { old, next } = await otherOrigins(t, "broker");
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
    hasCompleteRoster(name: string) {
      const state = { found: false, complete: false };
      const read = createMessageReader(
        (msg) => {
          if (isRecord(msg) && msg["type"] === "sessions") {
            state.found ||= JSON.stringify(msg["sessions"]).includes(name);
            state.complete ||= msg["more"] === false;
          }
        },
        (error) => assert.fail(error.message),
      );
      read(Buffer.concat(held));
      return state.found && state.complete;
    },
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
      originCheckout(cwd, "old");
      const { next } = await otherOrigins(t, `origin-peer-${inFlight}`);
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
            await waitFor(
              () => held.hasCompleteRoster("old-origin-lead"),
              "complete old roster from the broker",
            );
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
    originCheckout(cwd, "old");
    await otherOrigins(t, "origin-tool");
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
        await waitFor(
          () => held.hasCompleteRoster("old-origin-lead"),
          "old-origin roster held past the first model observation",
        );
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
