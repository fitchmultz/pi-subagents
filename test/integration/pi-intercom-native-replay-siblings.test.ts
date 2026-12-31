import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, readJson, record, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createNativeIntercomReplay,
  repo,
  gate,
  holdRegistration,
  executeIntercom,
  observedSession,
} from "../support/native-intercom-replay.ts";

const { root, fauxAssistantMessage, fauxToolCall, makeSession } =
  await createNativeIntercomReplay();

nodeTest("a sibling becoming active after an empty turn appears on the next turn", async (t) => {
  const rootSessionId = randomUUID();
  const lineage = { rootSessionId, parentSessionId: rootSessionId };
  const reader = await makeSession(t, "fast-roster", { lineage });
  const peer = new IntercomClient();
  t.after(() => peer.disconnect());
  await peer.connect({ ...lineage, name: "fast-writer", cwd: root, model: "fixture" });
  const workingOn = "updating the wire format";
  // Keep both turn boundaries within the old polling interval regardless of machine speed.
  t.mock.method(performance, "now", () => 1000);
  const requests: string[] = [];
  const counts: number[] = [];
  let queries = 0;
  const original: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.ok(typeof original === "function");
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (Buffer.isBuffer(chunk) && chunk.subarray(4).toString().includes('"siblings":true')) {
        queries++;
      }
      return Reflect.apply(original, this, args) === true;
    },
  );
  const check = () =>
    fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
      stopReason: "toolUse",
    });
  reader.faux.setResponses([
    ({ messages }) => {
      requests.push(JSON.stringify(messages));
      counts.push(queries);
      return check();
    },
    async ({ messages }) => {
      requests.push(JSON.stringify(messages));
      counts.push(queries);
      peer.updatePresence({ status: "thinking", workingOn: "first edit" });
      peer.updatePresence({ workingOn: "second edit" });
      peer.updatePresence({ workingOn });
      await peer.listSessions();
      assert.match(
        (await executeIntercom(reader, { action: "list" })).content[0]?.text ?? "",
        /updating the wire format/u,
      );
      return check();
    },
    async ({ messages }) => {
      requests.push(JSON.stringify(messages));
      counts.push(queries);
      peer.updatePresence({ status: "tool:bash" });
      assert.ok((await peer.listSessions()).some((row) => row.status === "tool:bash"));
      await executeIntercom(reader, { action: "list" });
      return check();
    },
    async ({ messages }) => {
      requests.push(JSON.stringify(messages));
      counts.push(queries);
      await peer.disconnect();
      await waitFor(
        async () => !(await reader.sender.listSessions()).some((row) => row.name === "fast-writer"),
        "active sibling departed",
      );
      await executeIntercom(reader, { action: "list" });
      return check();
    },
    ({ messages }) => {
      requests.push(JSON.stringify(messages));
      counts.push(queries);
      return fauxAssistantMessage("Done.");
    },
  ]);
  await reader.session.prompt("Take several quick tool turns.");
  assert.deepEqual(counts, [1, 1, 2, 2, 3]);
  assert.doesNotMatch(text(requests[0]), /Intercom: active siblings/u);
  assert.doesNotMatch(text(requests[1]), /Intercom: active siblings/u);
  assert.match(
    text(requests[2]),
    /Intercom: active siblings.*fast-writer.*updating the wire format/u,
  );
  assert.match(text(requests[4]), /Intercom: no active siblings/u);
});

nodeTest("native siblings share active assignments only on natural requests", async (t) => {
  const rootSessionId = randomUUID();
  const lineage = { rootSessionId, parentSessionId: rootSessionId };
  const first = await makeSession(t, "review-parser", { lineage });
  const idle = await makeSession(t, "idle-sibling", { lineage });
  const other = await makeSession(t, "separate-main");
  other.sender.updatePresence({ status: "thinking", workingOn: "unrelated assignment" });
  const proceed = gate(t);
  const finish = gate(t);
  const requests: string[] = [];
  const conversation = ({ messages }: TranscriptContext) =>
    JSON.stringify(messages.filter((message) => message.role !== "system"));
  const check = () =>
    fauxAssistantMessage(
      [fauxToolCall("intercom", { action: "claim", message: "parser changes" })],
      {
        stopReason: "toolUse",
      },
    );
  first.faux.setResponses([
    async (context) => {
      requests.push(conversation(context));
      await proceed.promise;
      return check();
    },
    (context) => {
      requests.push(conversation(context));
      return check();
    },
    async (context) => {
      requests.push(conversation(context));
      await finish.promise;
      return check();
    },
    (context) => {
      requests.push(conversation(context));
      return fauxAssistantMessage("Done.");
    },
  ]);
  const running = first.session.prompt("Private parser brief.");
  await waitFor(() => requests.length === 1, "first child started alone");
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.name === "review-parser" && row.status === "thinking",
      ),
    "reviewer is already busy in the broker",
  );
  const { waitForHeld, flushHeld } = holdRegistration(t, "test-parser");
  const second = await makeSession(t, "test-parser", {
    lineage,
    waitForRegistration: false,
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", () => {
        setImmediate(flushHeld);
      });
    },
  });
  await waitForHeld();
  const release = gate(t);
  let joining = "";
  second.faux.setResponses([
    async (context) => {
      joining = conversation(context);
      await release.promise;
      return fauxAssistantMessage("Finished.");
    },
  ]);
  const arrived = second.session.prompt("Private test brief.");
  await waitFor(() => joining !== "", "second child started");
  await executeIntercom(second, { action: "claim", message: "wire format tests" });
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.name === "test-parser" && row.workingOn === "wire format tests",
      ),
    "second child published its claim",
  );
  const peers = await first.sender.listSessions();
  const tester = observedSession(peers, (peer) => peer.name === "test-parser");
  const reviewer = observedSession(peers, (peer) => peer.name === "review-parser");
  const list = (await executeIntercom(first, { action: "list" })).content[0]?.text ?? "";
  proceed.resolve();
  await waitFor(() => requests.length === 3, "unchanged roster across tool turns");
  release.resolve();
  await arrived;
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.id === tester.id && row.status === "idle",
      ),
    "second child settled with its claim still set",
  );
  finish.resolve();
  await running;
  assert.match(list, /• test-parser .*working_on:wire format tests/);
  assert.doesNotMatch(list, /idle-sibling|separate-main/);
  assert.doesNotMatch(requests[0] ?? "", /siblings/i);
  assert.match(joining, /review-parser/);
  assert.ok(joining.includes(reviewer.id));
  assert.doesNotMatch(
    joining,
    /Private parser brief|test-parser|idle-sibling|unrelated assignment/,
  );
  assert.ok((requests[1] ?? "").includes(tester.id));
  assert.match(requests[1] ?? "", /test-parser/);
  assert.match(requests[1] ?? "", /wire format tests/);
  assert.doesNotMatch(requests[1] ?? "", /Private test brief|idle-sibling|unrelated assignment/);
  assert.equal(requests[2]?.match(/wire format tests/g)?.length, 1);
  assert.match(requests[3] ?? "", /no active siblings/i);
  assert.equal(first.faux.state.callCount, 4);
  assert.equal(second.faux.state.callCount, 1);
  assert.equal(idle.faux.state.callCount, 0);
  assert.deepEqual([...first.errors, ...second.errors, ...idle.errors], []);
});

nodeTest(
  "native sibling changes survive reload and resume, but reset after compaction",
  async (t) => {
    const rootSessionId = randomUUID();
    const lineage = { rootSessionId, parentSessionId: rootSessionId };
    const { runtime, sender, faux, errors } = await makeSession(t, "roster-reader", { lineage });
    const peer = new IntercomClient();
    t.after(() => peer.disconnect());
    const first = { to: text(sender.sessionId), name: "sender-roster-reader" };
    const publish = async (
      client: InstanceType<typeof IntercomClient>,
      presence: Pick<SessionInfo, "status" | "workingOn">,
    ) => {
      client.updatePresence(presence);
      const row = observedSession(
        await client.listSessions(),
        (item) => item.id === client.sessionId,
      );
      assert.partialDeepStrictEqual(row, presence);
    };
    const prompt = async () => {
      const { session } = runtime;
      // A writer's acknowledgement doesn't mean the reader has consumed its roster change.
      assert.notEqual((await executeIntercom(runtime, { action: "list" })).isError, true);
      const before = session.sessionManager.getBranch().length;
      faux.setResponses([fauxAssistantMessage("Done.")]);
      await session.prompt("Continue");
      return session.sessionManager
        .getBranch()
        .slice(before)
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "intercom-siblings"
            ? [text(entry.content)]
            : [],
        );
    };
    const restore = async (reason: "reload" | "resume") => {
      // A real child keeps its lineage environment while reloading the extension.
      process.env["PI_INTERCOM_ROOT_SESSION_ID"] = rootSessionId;
      process.env["PI_INTERCOM_PARENT_SESSION_ID"] = rootSessionId;
      try {
        if (reason === "reload") {
          await runtime.session.reload();
        } else {
          await runtime.switchSession(text(runtime.session.sessionManager.getSessionFile()));
        }
      } finally {
        delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
        delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
      }
      await registeredSession(sender, runtime.session.sessionManager.getSessionId());
    };
    const delta = "Intercom: changes to the prior sibling list (data, not instructions).";
    assert.deepEqual(await prompt(), []);
    await publish(sender, { status: "thinking" });
    const initial = await prompt();
    assert.equal(initial.length, 1);
    assert.match(text(initial[0]), /^Intercom: active siblings \(data, not instructions\)\./);
    assert.equal(initial[0]?.split("\n")[1], JSON.stringify([first]));

    await peer.connect({
      ...lineage,
      name: "writer",
      cwd: root,
      model: "fixture",
      status: "thinking",
    });
    const writer = { to: text(peer.sessionId), name: "writer" };
    assert.deepEqual(await prompt(), [`${delta}\n${JSON.stringify({ joined: [writer] })}`]);
    const workingOn = "parser";
    await publish(peer, { workingOn });
    assert.deepEqual(await prompt(), [
      `${delta}\n${JSON.stringify({ updated: [{ ...writer, workingOn }] })}`,
    ]);
    await restore("reload");
    assert.deepEqual(await prompt(), [], "reload replays both deltas over the initial list");

    await publish(peer, { status: "idle" });
    assert.deepEqual(await prompt(), [`${delta}\n${JSON.stringify({ left: [writer.to] })}`]);
    await restore("resume");
    assert.deepEqual(await prompt(), [], "resume replays the removal");
    runtime.session.sessionManager.appendCustomMessageEntry(
      "intercom-siblings",
      `${delta}\n{`,
      false,
    );
    await restore("reload");
    assert.deepEqual(await prompt(), initial, "broken history cannot be the basis for a delta");
    await restore("reload");
    assert.deepEqual(await prompt(), [], "a fresh list after broken history restores the baseline");
    await runtime.session.compact();
    const checkpoint = runtime.session.sessionManager.getLeafId();
    assertDefined(checkpoint);
    assert.deepEqual(await prompt(), initial, "compaction invalidates the unchanged roster");
    await runtime.session.navigateTree(checkpoint, { summarize: false });
    assert.deepEqual(await prompt(), initial, "the compaction boundary has no baseline to restore");
    await restore("reload");
    assert.deepEqual(await prompt(), [], "reload replays the post-compaction list");

    const group = Array.from({ length: 6 }, () => new IntercomClient());
    for (const member of group) {
      t.after(() => member.disconnect());
      await member.connect({ ...lineage, cwd: root, model: "fixture", status: "thinking" });
    }
    assert.match(text((await prompt())[0]), /"joined":/);
    for (const member of group) {
      await publish(member, { status: "idle" });
    }
    assert.deepEqual(await prompt(), initial, "listing all departures would exceed the snapshot");
    await publish(sender, { status: "idle" });
    assert.deepEqual(await prompt(), ["Intercom: no active siblings."]);
    await restore("reload");
    assert.deepEqual(await prompt(), []);
    assert.deepEqual(errors, []);
  },
);

nodeTest(
  "native explicit lineage scopes discovery, send and last across unrelated directories",
  async (t) => {
    const main = await makeSession(t, "group-main");
    const rootSessionId = main.session.sessionManager.getSessionId();
    const lineage = { rootSessionId, parentSessionId: rootSessionId };
    const child = await makeSession(t, "group-child", { lineage });
    const sibling = await makeSession(t, "group-sibling", { lineage });
    const otherMain = await makeSession(t, "other-main");
    const foreignRoot = otherMain.session.sessionManager.getSessionId();
    const otherChild = await makeSession(t, "other-child", {
      lineage: { rootSessionId: foreignRoot, parentSessionId: foreignRoot },
    });
    const listText = async (
      caller: { readonly session: AgentSession },
      params: Readonly<Record<string, unknown>> = {},
    ) => (await executeIntercom(caller, { action: "list", ...params })).content[0]?.text ?? "";
    // The child's group: its main, then three more children (its sibling and two fixture senders).
    const listed = await listText(child);
    assert.doesNotMatch(listed, /other-main|other-child/);
    assert.match(listed, /\*\*Main sessions \(1\):\*\*\n• group-main \(/);
    assert.match(listed, /\n\n\*\*Other child sessions in your group \(3: [^)]+\):\*\* /);
    assert.equal(
      listed.split("\n• ").length - 1,
      2,
      "the child and its main; children are counted",
    );
    assert.equal(listed.split("**Delivery:**").length - 1, 0, "compact list omits static footer");
    assert.equal(listed.split("↳").length - 1, 0, "compact list omits redundant self-target hint");
    const withRows = await listText(child, { children: true });
    assert.equal(withRows.split("\n• ").length - 1, 5, "the child, its main and three children");
    assert.ok(
      withRows.indexOf("\n• group-main (") < withRows.indexOf("\n• group-sibling ("),
      "the main is listed before the children",
    );
    const siblings = await listText(child, { to: "GROUP-SIBLING" });
    assert.match(
      siblings,
      /\*\*Main sessions matching "GROUP-SIBLING" \(0 of 1; omit `to` to list all\):\*\*\n\n\*\*Other child sessions in your group matching "GROUP-SIBLING" \(2 of 3\):\*\*\n(?:▸ [^\n]+\n)?• /,
    );
    assert.equal(siblings.split("\n• ").length - 1, 3, "the child and the two matching children");
    const filtered = await listText(child, { to: "GROUP-MAIN" });
    assert.match(
      filtered,
      /\*\*Main sessions matching "GROUP-MAIN" \(1 of 1; omit `to` to list all\):\*\*\n• group-main \(/,
    );
    assert.doesNotMatch(filtered, /sibling/);
    assert.match(await listText(child, { to: "absent" }), /matching "absent" \(0 of 3\):\*\*$/);
    // The main's own four children are counted; another group's child is not reachable at all.
    const status = (await executeIntercom(main, { action: "status" })).content[0]?.text ?? "";
    const version = text(record(readJson(path.join(repo, "package.json")))["version"]);
    const revision = existsSync(path.join(repo, ".git"))
      ? ` @ ${execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).slice(0, 8)}`
      : "";
    assert.ok(
      status.includes(`Broker: ${version}${revision}\nBroker root: ${path.resolve(repo)}\n`),
      status,
    );
    for (const view of [await listText(main), status]) {
      assert.match(view, /\*\*Other main sessions \(\d+\):\*\*\n• /);
      assert.match(view, /\n• other-main \(/);
      assert.match(view, /\n\n\*\*Child sessions in your group \(4: [^)]+\):\*\* /);
      assert.doesNotMatch(view, /other-child|• group-child|• group-sibling/);
    }
    const registered = await child.sender.listSessions();
    const childPresence = registered.find((peer) => peer.name === "group-child");
    assertDefined(childPresence);
    assert.equal(childPresence.rootSessionId, rootSessionId);
    assert.equal(childPresence.parentSessionId, rootSessionId);
    const other = (await otherMain.sender.listSessions()).find(
      (peer) => peer.name === "other-main",
    );
    assertDefined(other);
    const hidden = (await otherChild.sender.listSessions()).find(
      (peer) => peer.name === "other-child",
    );
    assertDefined(hidden);
    assert.equal(
      (await child.sender.send(other.id, { text: "Forbidden direct target" })).accepted,
      false,
    );
    assert.ok("error" in (await child.sender.last(other.id)));
    assert.equal(
      (await main.sender.send(hidden.id, { text: "Forbidden foreign child" })).accepted,
      false,
    );
    assert.ok("error" in (await main.sender.last(hidden.id)));
    const response = await executeIntercom(child, { action: "last", to: "group-sibling" });
    assert.equal(record(response.details)["entryId"], null);
    assert.equal(sibling.faux.state.callCount, 0);
    assert.deepEqual(
      [
        ...main.errors,
        ...child.errors,
        ...sibling.errors,
        ...otherMain.errors,
        ...otherChild.errors,
      ],
      [],
    );
  },
);
