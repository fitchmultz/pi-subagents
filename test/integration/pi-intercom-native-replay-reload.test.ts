import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";
import { waitFor } from "../support/native-readiness.ts";
import { array, record, strings, text, numberValue } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createNativeIntercomReplay,
  repo,
  gate,
  property,
  at,
  observedSession,
  inboundId,
} from "../support/native-intercom-replay.ts";

const {
  root,
  agentDir,
  sdkRoot,
  parseSessionEntries,
  evidenceDir,
  fauxAssistantMessage,
  fauxToolCall,
  makeSession,
} = await createNativeIntercomReplay();

nodeTest("native reload retries an idle trigger whose preparation failed", async (t) => {
  let failPreparation = true;
  const receiver = await makeSession(t, "failed-trigger-reload", {
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", (event) => {
        if ("messageType" in event && event.messageType === "custom" && failPreparation) {
          return {
            message: {
              customType: "broken-preparation",
              display: false,
              get content(): string {
                throw new Error("Failed to prepare draft");
              },
            },
          };
        }
        return;
      });
    },
  });
  receiver.faux.setResponses([fauxAssistantMessage("Handled retried trigger")]);
  await receiver.send("failed-idle-trigger");
  await waitFor(
    () => receiver.errors.length > 0 && receiver.session.isIdle,
    "failed idle trigger preparation",
  );
  const failures = receiver.errors.length;
  await sleep(500);
  assert.equal(
    receiver.errors.length,
    failures,
    "a persistently failing idle trigger must not loop on timer retries",
  );
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 1"),
    "retryable trigger handoff",
  );
  assert.equal(receiver.faux.state.callCount, 0);
  await receiver.session.reload();
  failPreparation = false;
  await waitFor(
    () =>
      receiver.faux.state.callCount === 1 && receiver.visible("failed-idle-trigger").length === 1,
    "trigger retried after reload",
  );
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 0"),
    "delivered trigger journal",
  );
  assert.equal(receiver.visible("failed-idle-trigger").length, 1);
});

nodeTest("native persistently failed idle trigger recovers on the next prompt", async (t) => {
  let failPreparation = true;
  const receiver = await makeSession(t, "failed-trigger-prompt", {
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", (event) => {
        if ("messageType" in event && event.messageType === "custom" && failPreparation) {
          return {
            message: {
              customType: "broken-preparation",
              display: false,
              get content(): string {
                throw new Error("Failed to prepare draft");
              },
            },
          };
        }
        return;
      });
    },
  });
  receiver.faux.setResponses([
    fauxAssistantMessage("Prompt handled"),
    fauxAssistantMessage("Recovered trigger handled"),
  ]);
  await receiver.send("prompt-recovered-trigger");
  await waitFor(
    () => receiver.errors.length > 0 && receiver.session.isIdle,
    "failed idle trigger preparation",
  );
  failPreparation = false;
  await receiver.session.prompt("Continue");
  await waitFor(
    () =>
      receiver.faux.state.callCount === 2 &&
      receiver.visible("prompt-recovered-trigger").length === 1 &&
      receiver.session.isIdle,
    "trigger recovered after the next prompt",
  );
  assert.equal(receiver.visible("prompt-recovered-trigger").length, 1);
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 0"),
    "delivered trigger journal",
  );
});

function assertNoUnexpectedReloadTriggerErrors(
  receiver: Pick<Awaited<ReturnType<typeof makeSession>>, "context" | "errors">,
): void {
  const unexpectedErrors = receiver.errors.filter(
    (error) =>
      property(error, "event") !== "send_message" ||
      property(error, "error") !==
        "Session is changing; new turns and compaction are not admitted" ||
      property(error, "extensionPath") !== "<runtime>",
  );
  assert.deepEqual(unexpectedErrors, []);
  if (!("tryShutdownIfIdle" in receiver.context())) {
    assert.deepEqual(receiver.errors, []);
  } else {
    assert.ok(receiver.errors.length <= 1);
  }
}

nodeTest(
  "native reload during a yielded trigger batch keeps the trigger deliverable",
  async (t) => {
    const receiver = await makeSession(t, "reload-trigger-yield");
    receiver.faux.setResponses([
      fauxAssistantMessage("Handled recovered followers"),
      fauxAssistantMessage("Handled reloaded trigger"),
    ]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-yield",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`yield-follower-${index}`);
    }
    seed("yield-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "yield-follower-0"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload during the yielded trigger batch");
    await reloading;
    await waitFor(
      () =>
        receiver.visible("yield-trigger").length === 1 &&
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1,
      "deliverable trigger after reload",
    );
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest(
  "native reload on follower 96 keeps the trigger queued and delivers it once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-follower-96", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-follower-96",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`late-follower-${index}`);
    }
    seed("late-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "late-follower-96"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload on follower 96");
    await reloading;
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await waitFor(
      () =>
        receiver.visible("late-trigger").length >= 1 &&
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1,
      "late trigger after reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("late-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest(
  "native follower-96 reload overlapping a failed before_agent_start retries after idle reload",
  async (t) => {
    const preparation = gate(t);
    const failure = gate(t);
    let failPreparation = true;
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-follower-96-failure", {
      fixtureFirst: true,
      configure(pi) {
        // An earlier async extension shutdown lets the outgoing batch hand off the trigger first.
        pi.on("session_shutdown", async (event) => {
          if (event.reason === "reload") {
            await Promise.resolve();
          }
        });
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
            if (failPreparation) {
              return {
                message: {
                  customType: "broken-preparation",
                  display: false,
                  get content(): string {
                    failure.resolve();
                    throw new Error("Failed to prepare draft");
                  },
                },
              };
            }
          }
          return;
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled retried trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-follower-96-failure",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`late-follower-${index}`);
    }
    seed("late-trigger");
    // Unrelated pending mail makes ctx.hasPendingMessages() true during reload; the explicit
    // queueOwned:false busy checkpoint must still keep the failed trigger retryable.
    await receiver.session.steer("Unrelated pending mail stays queued during the reload");
    assert.equal(receiver.context().hasPendingMessages(), true);
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "late-follower-96"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload on follower 96");
    await reloading;
    assert.equal(receiver.context().hasPendingMessages(), true);
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await failure.promise;
    await waitFor(() => receiver.session.isIdle, "failed trigger preparation after reload");
    assert.equal(receiver.faux.state.callCount, 0);
    failPreparation = false;
    await receiver.session.reload();
    await waitFor(
      () =>
        receiver.faux.state.callCount === 1 &&
        receiver.visible("late-trigger").length === 1 &&
        receiver.session.isIdle,
      "trigger retried after idle reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("late-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 2);
  },
);

nodeTest(
  "native gated async before_agent_start rejects reload and delivers the idle trigger once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-async-start", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    await receiver.send("async-trigger");
    await waitFor(() => preparations > 0, "gated trigger preparation");
    assert.equal(receiver.session.isStreaming, true);
    assert.equal(preparations, 1);
    const reloading = receiver.session.reload();
    await assert.rejects(reloading, /Wait for the current response to finish before reloading/);
    preparation.resolve();
    await waitFor(
      () =>
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1 &&
        receiver.visible("async-trigger").length === 1,
      "idle trigger settlement after blocked preparation",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("async-trigger").length, 1);
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native async before_agent_start spanning an in-flight reload places the trigger once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-async-in-flight", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-async-in-flight",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`async-follower-${index}`);
    }
    seed("async-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "async-follower-0"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload during the yielded trigger batch");
    await reloading;
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await waitFor(
      () =>
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1 &&
        receiver.visible("async-trigger").length === 1,
      "trigger settlement after reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("async-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest(
  "native recovery, compaction, and reload preserve receipts without replaying consumed messages",
  async (t) => {
    const originalResponse = gate(t);
    const recoveryResponse = gate(t);
    const receiver = await makeSession(t, "compact-reload");
    receiver.faux.setResponses([
      async () => {
        await originalResponse.promise;
        return fauxAssistantMessage("Aborted");
      },
      async () => {
        await recoveryResponse.promise;
        return fauxAssistantMessage("Handled");
      },
      fauxAssistantMessage("Fresh window"),
      fauxAssistantMessage("Continued"),
    ]);
    const running = receiver.session.prompt("Start abortable work");
    await waitFor(() => receiver.faux.state.callCount === 1, "original provider request");
    await receiver.send("trigger");
    await receiver.send("appended-follower");
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 2"),
      "two native handoffs",
    );
    receiver.session.clearQueue();
    receiver.session.agent.abort();
    originalResponse.resolve();
    await waitFor(() => receiver.faux.state.callCount === 2, "recovery provider request");
    const resetContext = property(receiver.session, "newContext");
    const canResetContext = typeof resetContext === "function";
    if (typeof resetContext === "function") {
      const result: unknown = Reflect.apply(resetContext, receiver.session, [
        { handoff: "The intercom messages were handled." },
      ]);
      await Promise.resolve(result);
    }
    recoveryResponse.resolve();
    // Pi joins settlement-triggered runs; release recovery before awaiting the original prompt.
    await running;
    await waitFor(() => receiver.settled() >= 2 && receiver.session.isIdle, "recovery boundary");
    if (canResetContext) {
      assert.equal(
        receiver.session.messages.some(
          (message: unknown) => inboundId(message) === "appended-follower",
        ),
        false,
      );
    }
    assert.equal(receiver.visible("appended-follower").length, 1);
    assert.deepEqual(
      receiver.session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom_message")
        .map((entry) => inboundId(entry))
        .filter((id) => id === "trigger" || id === "appended-follower"),
      ["trigger", "appended-follower"],
      "recovery keeps admission order",
    );
    assert.equal(
      receiver.events.filter(
        (event) => event["type"] === "extension.message_end" && event["id"] === "trigger",
      ).length,
      0,
    );
    assert.match(await receiver.status(), /Pending inbound messages: 0/);

    await receiver.session.prompt("Continue after recovery");
    await receiver.session.compact();
    assert.ok(
      receiver.session.sessionManager
        .getEntries()
        .some((entry: { readonly type: string }) => entry.type === "compaction"),
    );
    await receiver.session.reload();
    assert.equal(
      receiver.events.filter(
        (event) => event["type"] === "extension.session_start" && event["reason"] === "reload",
      ).length,
      1,
    );
    await receiver.session.prompt("Continue after reload");
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 4);
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(receiver.errors, []);
    t.diagnostic(
      "recovery retains each receipt once in history; actual compact/reload never replays it; optional context reset also prunes the active window.",
    );
  },
);

async function receiveResume(child: ChildProcess) {
  const received: unknown = await once(child, "message", { signal: AbortSignal.timeout(8_000) });
  const frame = record(array(received)[0]);
  assert.equal(frame["sdkRoot"], sdkRoot, "restart must use the replay process's SDK");
  assert.ok(typeof frame["nativeQueued"] === "boolean");
  return [
    {
      type: text(frame["type"]),
      sessionId: text(frame["sessionId"]),
      sessionFile: text(frame["sessionFile"]),
      modelCalls: numberValue(frame["modelCalls"]),
      nativeQueued: frame["nativeQueued"],
      status: text(frame["status"]),
      visibleIds: strings(frame["visibleIds"]),
      checkpointOwners: strings(frame["checkpointOwners"]),
      provenance: record(frame["provenance"]),
      errors: array(frame["errors"]),
    },
  ];
}

nodeTest(
  "native prior delegation calls and results remain in provider context after reload",
  async (t) => {
    let seen = "";
    const receiver = await makeSession(t, "prior-delegation", {
      configure(pi) {
        pi.registerTool({
          name: "delegate",
          label: "Delegate fixture",
          description: "Native historical tool receipt",
          parameters: Type.Object({ prompt: Type.String() }),
          async execute() {
            return {
              content: [{ type: "text", text: "Literal complete delegated result" }],
              details: { retained: true },
            };
          },
        });
      },
    });
    receiver.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "delegate",
          { prompt: "Entire invoking agent prompt" },
          { id: "historical-delegation" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Delegation finished"),
      (context) => {
        seen = JSON.stringify(context);
        return fauxAssistantMessage("History retained");
      },
    ]);
    await receiver.session.prompt("Do the fixture delegation");
    await receiver.session.reload();
    await receiver.session.prompt("Read the earlier native call and result");
    assert.match(seen, /historical-delegation/);
    assert.match(seen, /Entire invoking agent prompt/);
    assert.match(seen, /Literal complete delegated result/);
    const results = receiver.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
    assert.equal(results.length, 1);
    assert.equal(at(results[0], "message", "toolCallId"), "historical-delegation");
    assert.deepEqual(receiver.errors, []);
  },
);

function restartFixture(t: TestContext, mode: string, directory: string, sessionFile?: string) {
  const child = spawn(
    process.execPath,
    [
      path.join(repo, "test/fixtures/pi-intercom-native-resume.mjs"),
      mode,
      directory,
      ...(sessionFile !== undefined ? [sessionFile] : []),
    ],
    {
      cwd: root,
      env: {
        PATH: process.env["PATH"],
        HOME: process.env["HOME"],
        USERPROFILE: process.env["USERPROFILE"],
        TMPDIR: tmpdir(),
        PI_CODING_AGENT_DIR: agentDir,
        PI_INTERCOM_RUNTIME_DIR: process.env["PI_INTERCOM_RUNTIME_DIR"],
        PI_OFFLINE: "1",
        JITI_FS_CACHE: path.join(root, "jiti-child"),
        PI_PACKAGE_DIR: sdkRoot,
        PI_INTERCOM_TEST_EXTENSION: process.env["PI_INTERCOM_TEST_EXTENSION"],
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  const messages: unknown[] = [];
  child.on("message", (message: unknown) => {
    messages.push(message);
  });
  assert.ok(child.stdout && child.stderr);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const collect = (chunk: unknown) => {
    output += text(chunk);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const exited = once(child, "exit");
  const result = receiveResume(child);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
    if (evidenceDir !== undefined && evidenceDir !== "") {
      writeFileSync(
        path.join(root, `${path.basename(directory)}-${mode}.json`),
        JSON.stringify({ messages, output }, null, 2),
      );
    }
  });
  return { child, result, exited };
}

nodeTest(
  "fresh native processes resume pending messages once without fork/new-session adoption",
  async (t) => {
    const sender = new IntercomClient();
    await sender.connect({ name: "restart-sender", cwd: root, model: "fixture" });
    t.after(() => sender.disconnect());
    const seed = restartFixture(t, "seed", path.join(root, "restart-seed"));
    const [ready] = await seed.result;
    assert.ok(ready !== undefined, "expected a ready fixture result");
    assert.equal(ready.type, "ready");
    for (const message of [
      { messageId: "native-steer", text: "native steering handoff" },
      { messageId: "native-steer-second", text: "second steering handoff" },
    ]) {
      assert.equal((await sender.send("restart-parent", message)).accepted, true);
    }
    const snapshotPromise = receiveResume(seed.child);
    seed.child.send({ action: "snapshot" });
    const [snapshot] = await snapshotPromise;
    assert.ok(snapshot !== undefined, "expected a snapshot result");
    assert.equal(snapshot.nativeQueued, true);
    assert.match(snapshot.status, /Pending inbound messages: 2/);
    assert.deepEqual(snapshot.visibleIds, []);
    const snapshotSteer = record(snapshot.provenance["native-steer"]);
    const beforePlacement = record(record(snapshotSteer["current"])["receipt"]);
    assert.equal(beforePlacement["nativeHandoff"], true);
    assert.equal(beforePlacement["placementEntryId"], null);
    assert.equal(record(beforePlacement["sender"])["peerId"], sender.sessionId);
    const saved = parseSessionEntries(readFileSync(ready.sessionFile, "utf8"));
    seed.child.kill("SIGKILL");
    await seed.exited;

    let forkCheckpointOwners: string[] = [];
    for (const mode of ["fork", "new"]) {
      const fresh = restartFixture(t, mode, path.join(root, `restart-${mode}`), ready.sessionFile);
      // These processes share a broker target and must not overlap.
      const [result] = await fresh.result;
      assert.ok(result !== undefined, "expected a fresh restart result");
      // Release the previous native process before starting its successor.
      await fresh.exited;
      assert.notEqual(result.sessionId, ready.sessionId);
      assert.equal(
        result.modelCalls,
        0,
        `${mode} must not adopt another session's pending messages`,
      );
      assert.deepEqual(result.visibleIds, []);
      assert.match(result.status, /Pending inbound messages: 0/);
      if (mode === "fork") {
        forkCheckpointOwners = [...result.checkpointOwners];
        const freshSteer = record(result.provenance["native-steer"]);
        assert.deepEqual(record(freshSteer["current"]), { error: "receipt_not_found" });
        assert.deepEqual(record(freshSteer["original"]), {
          error: "publication_unavailable",
        });
      }
      assert.deepEqual(result.errors, []);
    }

    for (const attempt of [1, 2]) {
      const resumed = restartFixture(
        t,
        "resume",
        path.join(root, `restart-resume-${attempt}`),
        ready.sessionFile,
      );
      // The second resume must read the journal produced by the first resume.
      const [result] = await resumed.result;
      assert.ok(result !== undefined, "expected a resumed restart result");
      // Do not overlap native processes that own the same saved session.
      await resumed.exited;
      assert.equal(result.sessionId, ready.sessionId);
      const resumedSteer = record(result.provenance["native-steer"]);
      const recoveredReceipt = record(record(resumedSteer["current"])["receipt"]);
      assert.equal(recoveredReceipt["rootSessionId"], ready.sessionId);
      assert.equal(record(recoveredReceipt["sender"])["peerId"], sender.sessionId);
      assert.equal(recoveredReceipt["checkpointEntryId"], beforePlacement["checkpointEntryId"]);
      assert.equal(recoveredReceipt["textSha256"], beforePlacement["textSha256"]);
      assert.equal(typeof recoveredReceipt["placementEntryId"], "string");
      assert.equal(
        result.modelCalls,
        attempt === 1 ? 1 : 0,
        "only the first resume needs a delivery turn",
      );
      assert.deepEqual(
        result.visibleIds.toSorted((a, b) => a.localeCompare(b)),
        ["native-steer", "native-steer-second"],
      );
      assert.match(result.status, /Pending inbound messages: 0/);
      assert.deepEqual(result.errors, []);
    }
    assert.deepEqual(forkCheckpointOwners, [ready.sessionId]);
    assert.equal(
      saved.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "intercom_delivery" &&
          at(entry, "data", "entry") !== undefined,
      ).length,
      2,
      "each received body is checkpointed once before process loss",
    );
  },
);
