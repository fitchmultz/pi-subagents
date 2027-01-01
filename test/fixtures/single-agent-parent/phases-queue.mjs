import { contentText, isAssistantEntry } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  CompletionNoticeSchema,
  ResultSchema,
  isCompletionIdentity,
  parseJournalLine,
  parseValidated,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function busyQueueBoundary({
  errors,
  faux,
  fauxAssistantMessage,
  fauxToolCall,
  getAgentAPI,
  manager,
  requests,
  resultEntries,
  root,
  runDetails,
  runDir,
  sdk,
  session,
}) {
  const api = getAgentAPI();
  assert.ok(api);
  session.setSteeringMode("all");
  const first = "BUSY_STEER_FIRST";
  const second = "BUSY_STEER_SECOND";
  const third = "BUSY_STEER_THIRD";
  const fourth = "BUSY_STEER_FOURTH";
  const follow = "BUSY_FOLLOW_UP";
  const prompt = "HOLD:boundary";
  const child = `CHILD_LITERAL_RESULT:${prompt}`;
  const expected = [first, second, third, fourth, child];
  const delegate = "busy-boundary-delegate";
  const pad = "busy-boundary-read";
  /** @type {string | undefined} */
  let savedId;
  api.on("tool_result", async (event) => {
    if (event.toolCallId !== pad) {
      return;
    }
    assert.equal(event.isError, false);
    assert.equal(session.isStreaming, true);
    const launch = resultEntries(delegate)[0]?.message;
    assert.ok(launch && !launch.isError);
    const id = runDetails(launch).id;
    await until(
      () => requests().some((request) => request.prompt === prompt),
      "child is streaming",
    );
    const steer = (/** @type {string} */ text) =>
      api.sendMessage(
        { customType: "busy-boundary", content: text, display: true },
        { deliverAs: "steer" },
      );
    steer(first);
    await session.steer(second);
    await session.followUp(follow);
    steer(third);
    await session.steer(fourth);

    const file = path.join(runDir(id), "result.json");
    const deadline = performance.now() + 15_000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    fs.writeFileSync(path.join(root, "release-boundary"), "release");
    // The actor can publish independently, but this owner must not service a watch
    // callback or recovery timer between publication and the ordinary tool boundary.
    while (!fs.existsSync(file)) {
      assert.ok(performance.now() < deadline, "child publishes a result while read is still open");
      Atomics.wait(sleeper, 0, 0, 5);
    }
    const saved = readValidated(ResultSchema, file);
    assert.equal(saved.status, "completed");
    assert.ok(saved.terminalEntryId !== undefined && saved.terminalEntryId.length > 0);
    assert.ok(fs.readFileSync(path.join(runDir(id), "output.txt"), "utf8").includes(child));
    savedId = id;
  });

  /** @type {string[][]} */
  const observed = [];
  /** @type {import("@earendil-works/pi-ai").FauxResponseFactory} */
  const observe = ({ messages }) => {
    observed.push(
      messages.flatMap(({ role, content }) =>
        role === "user"
          ? [...expected, follow].filter((marker) => JSON.stringify(content).includes(marker))
          : [],
      ),
    );
    return fauxAssistantMessage("Handled the busy parent input.");
  };
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall(
        "delegate",
        { prompt, model: "single-agent-fixture/literal-model" },
        { id: delegate },
      ),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(fauxToolCall("read", { path: "AGENTS.md" }, { id: pad }), {
      stopReason: "toolUse",
    }),
    observe,
    observe,
    observe,
  ]);
  await session.prompt("Continue ordinary tool work while a child finishes.");
  await session.waitForIdle();
  assert.deepEqual(errors, []);
  assert.ok(savedId !== undefined, "a real child result preceded the read tool boundary");
  assert.deepEqual(
    observed[0],
    expected,
    "the next request includes the saved report in FIFO order",
  );
  assert.deepEqual(
    observed,
    [expected, [...expected, follow]],
    "follow-up stays in its own request",
  );
  const journal = manager.getSessionFile();
  assert.ok(journal !== undefined);
  const receipts = sdk.SessionManager.open(journal)
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "agent-completion");
  assert.deepEqual(
    receipts.map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id),
    [savedId],
    "the child has exactly one physical receipt",
  );
}

/** @param {Fixture} fixture */
export async function queue(fixture) {
  const {
    InMemoryCredentialStore,
    agentDir,
    agents,
    call,
    completionNotice,
    cwd,
    errors,
    faux,
    fauxAssistantMessage,
    fauxProvider,
    manager,
    notices,
    phase,
    requests,
    root,
    runDetails,
    runDir,
    sdk,
    session,
    sessionless,
  } = fixture;
  const receipt = await call(
    "delegate",
    { prompt: "HOLD:queue", model: "single-agent-fixture/literal-model" },
    "queued-launch",
  );
  assert.equal(receipt.isError, false);
  const runId = runDetails(receipt).id;
  const queuedRuns = [{ id: runId, prompt: "HOLD:queue", release: "queue" }];
  await until(
    () => requests().some((request) => request.prompt === "HOLD:queue"),
    "native child provider starts",
  );
  if (phase !== "queue-drop-sessionless") {
    const second = await call(
      "delegate",
      {
        prompt: "HOLD:queuesecond",
        model: "single-agent-fixture/literal-model",
      },
      "queued-second-launch",
    );
    assert.equal(second.isError, false, JSON.stringify(second));
    queuedRuns.push({
      id: runDetails(second).id,
      prompt: "HOLD:queuesecond",
      release: "queuesecond",
    });
    await until(
      () => requests().some((request) => request.prompt === "HOLD:queuesecond"),
      "second independent child provider starts",
    );
  }
  const expectedIds = queuedRuns.map((run) => run.id).sort();
  const queuedIds = () => {
    const steering = session.agent.steeringMode;
    const followUp = session.agent.followUpMode;
    try {
      session.agent.steeringMode = "all";
      session.agent.followUpMode = "all";
      return session.agent
        .peekQueuedMessages()
        .filter((message) => message.role === "custom" && message.customType === "agent-completion")
        .map((message) =>
          "details" in message && isCompletionIdentity(message.details)
            ? message.details.id
            : undefined,
        )
        .sort((a, b) => (a ?? "").localeCompare(b ?? ""));
    } finally {
      session.agent.steeringMode = steering;
      session.agent.followUpMode = followUp;
    }
  };
  const scanCall = (/** @type {string} */ id) =>
    fauxAssistantMessage(
      [
        {
          type: "toolCall",
          id,
          name: "agent_runs",
          // Exercise a real tool boundary inside the active tool loop.
          arguments: { action: "inspect", id: runId, length: 4 },
        },
      ],
      { stopReason: "toolUse" },
    );
  /** @type {{ promise: Promise<void>, resolve: () => void }} */
  const entered = Promise.withResolvers();
  /** @type {import("@earendil-works/pi-ai").Message[] | undefined} */
  let cachePrefix;
  /** @type {{ receipts: number, prefix: unknown }[]} */
  const deliverySteps = [];
  faux.setResponses([
    async (context, options) => {
      cachePrefix = structuredClone(context.messages);
      entered.resolve();
      while (options?.signal?.aborted !== true) {
        if (fs.existsSync(path.join(root, "release-parent"))) {
          return phase === "queue-steer"
            ? scanCall("steer-boundary-one")
            : fauxAssistantMessage("PARENT_HELD_COMPLETE");
        }
        // The explicit provider release or abort settles the actual native run.
        await delay(10);
      }
      return fauxAssistantMessage("PARENT_ABORTED", { stopReason: "aborted" });
    },
    async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
      if (phase === "queue-steer") {
        deliverySteps.push({
          receipts: notices().length,
          prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
        });
        return scanCall("steer-boundary-two");
      }
      return fauxAssistantMessage("NOTIFICATION_CONSUMED");
    },
    async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
      if (phase === "queue-steer") {
        deliverySteps.push({
          receipts: notices().length,
          prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
        });
        return fauxAssistantMessage("PARENT_TOOL_LOOP_FINISHED");
      }
      return fauxAssistantMessage("BARRIER_COMPLETE");
    },
    async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
      if (phase === "queue-steer") {
        deliverySteps.push({
          receipts: notices().length,
          prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
        });
      }
      return fauxAssistantMessage("PARENT_FIRST_FOLLOWUP_CONSUMED");
    },
    async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
      if (phase === "queue-steer") {
        deliverySteps.push({
          receipts: notices().length,
          prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
        });
      }
      return fauxAssistantMessage("PARENT_FINAL_AFTER_FOLLOWUP");
    },
  ]);
  const callsBeforeHeld = faux.state.callCount;
  const heldParent = session.prompt("HOLD_PARENT_LITERAL");
  await entered.promise;
  queuedRuns.forEach((run) => {
    fs.writeFileSync(path.join(root, `release-${run.release}`), "release");
  });
  const observe = () => {
    const tool = session.agent.state.tools.find((candidate) => candidate.name === "agent_runs");
    assert.ok(tool !== undefined, "expected the agent_runs tool");
    return tool.execute(
      "queue-barrier",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
  };
  await until(
    () => queuedRuns.every((run) => fs.existsSync(path.join(runDir(run.id), "result.json"))),
    "both independent children publish their canonical result",
  );
  let inspected = await observe();
  assert.deepEqual(
    queuedIds(),
    expectedIds,
    "actual queued messages retain each distinct completion ID",
  );
  assert.equal(notices().length, 0);
  assert.equal(
    runDetails(inspected).nativeReceipt,
    null,
    "queue admission is not native publication",
  );
  if (phase === "queue-steer") {
    fs.writeFileSync(path.join(root, "release-parent"), "release");
    await heldParent;
    assert.deepEqual(
      deliverySteps.map((step) => step.receipts),
      [1, 2],
      "completions deliver as steering at tool boundaries during the active tool loop",
    );
    for (const step of deliverySteps) {
      assert.deepEqual(
        step.prefix,
        cachePrefix,
        "completions append without rewriting the provider prompt prefix",
      );
    }
  } else if (phase.startsWith("queue-drop")) {
    session.clearQueue();
    assert.equal(session.agent.hasQueuedMessages(), false);
    inspected = await observe();
    assert.equal(runDetails(inspected).nativeReceipt, null);
    assert.equal(
      session.agent.hasQueuedMessages(),
      false,
      "owner processed a scan while parent held: dropped admission stays absorbed until settlement",
    );
    fs.writeFileSync(path.join(root, "release-parent"), "release");
    await heldParent;
    if (phase === "queue-drop-two") {
      assert.equal(
        faux.state.callCount,
        callsBeforeHeld + 2,
        "idle backlog starts exactly one recovery request",
      );
      assert.equal(notices().length, 2, "settled backlog never requeues another deferred wakeup");
    }
  } else {
    const otherFaux = fauxProvider({
      provider: "independent-owner",
      models: [{ id: "other-model" }],
    });
    otherFaux.setResponses([fauxAssistantMessage("OTHER_NATIVE_OWNER_SETTLED")]);
    const otherModels = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    otherModels.registerNativeProvider(otherFaux.provider);
    const otherManager = sdk.SessionManager.create(cwd, path.join(root, "other-owner-sessions"));
    assert.notEqual(otherManager.getSessionId(), manager.getSessionId());
    const otherServices = await sdk.createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: otherModels,
      settingsManager: sdk.SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [agents],
      },
    });
    const other = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services: otherServices,
          sessionManager,
          model: otherFaux.getModel(),
        })),
        services: otherServices,
        diagnostics: otherServices.diagnostics,
      }),
      { cwd, agentDir, sessionManager: otherManager },
    );
    try {
      await other.session.bindExtensions({
        mode: "print",
        onError: (error) => {
          errors.push(error);
        },
      });
      await other.session.prompt(
        "Settle a different actual native owner while the first owner remains held",
      );
      await other.session.waitForIdle();
      const terminal = otherManager.getBranch().findLast(isAssistantEntry);
      assert.ok(terminal !== undefined, "expected the terminal assistant message");
      assert.equal(contentText(terminal.message), "OTHER_NATIVE_OWNER_SETTLED");
      await observe();
      assert.deepEqual(
        queuedIds(),
        expectedIds,
        "another native owner's settlement cannot clear either admission",
      );
    } finally {
      await other.dispose();
    }
    await session.abort();
    await heldParent;
    assert.deepEqual(
      queuedIds(),
      expectedIds,
      "actual abort retains both distinct native queued messages",
    );
    await session.reload();
    await observe();
    assert.equal(notices().length, 0);
    assert.deepEqual(
      queuedIds(),
      expectedIds,
      "reload and the actual owner scan retain both admissions once",
    );
    await session.prompt("CONSUME_RETAINED_QUEUE_LITERAL");
  }
  await until(
    () => notices().length === expectedIds.length,
    "every independent completion publishes after native settlement/recovery",
  );
  await session.waitForIdle();
  await observe();
  assert.deepEqual(
    notices()
      .map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id)
      .sort(),
    expectedIds,
  );
  queuedRuns.forEach((run) => {
    assert.match(completionNotice(run.id), new RegExp(`CHILD_LITERAL_RESULT:${run.prompt}`));
  });
  if (sessionless) {
    const answered = await call("agent_runs", { action: "list" }, "queue-list-after-receipt");
    assert.equal(answered.isError, false, JSON.stringify(answered));
    assert.deepEqual(
      notices()
        .map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id)
        .sort(),
      expectedIds,
      "settled user turns after native recovery publish no duplicate",
    );
  } else {
    const physical = fs
      .readFileSync(manager.getSessionFile() ?? "", "utf8")
      .trim()
      .split("\n")
      .map(parseJournalLine)
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.deepEqual(
      physical.map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id).sort(),
      expectedIds,
      "each independent completion is physically published once without duplicates",
    );
  }
}
