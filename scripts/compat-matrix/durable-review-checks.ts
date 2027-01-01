import assert from "node:assert/strict";
import {
  assertArray,
  assertFunction,
  assertNumber,
  callAsyncMethod,
  callMethod,
  getProp,
  type CellCheckResult,
  pollUntil,
  runCheck,
} from "./common.ts";
import {
  actorInputText,
  allConversationEntries,
  allUserText,
  createRoutedResponder,
  findToolResults,
  getFauxHelpers,
  lastNonSystemMessage,
  latestUserText,
  makeTextMessage,
  makeToolCallMessage,
  messageText,
  openDurableHarness,
  parseToolResultMessageJson,
  submitAndWait,
  type DurableHost,
} from "./durable-helpers.ts";

export async function checkReviewGuidance(
  host: DurableHost,
  checks: CellCheckResult[],
): Promise<void> {
  const { durable, backgroundContext: ctx } = host;
  const native = (name: string) => assertFunction(durable[name], `Durable.${name}`);
  const helpers = getFauxHelpers(host);
  const primary = "review fixture primary";
  const draft = "review fixture provisional answer";
  const decision = "review fixture asks child to continue";
  const kept = "review fixture kept Intercom input";
  const tool = "review_fixture_boundary";

  for (const scenario of ["continued primary", "kept input", "without tools", "stop"] as const) {
    await runCheck(checks, `durable: queued guidance during review (${scenario})`, async () => {
      const keep = scenario === "kept input";
      const guidance = Array.from(
        { length: scenario === "continued primary" || scenario === "without tools" ? 8 : 2 },
        (_, index) => `queued review guidance ${index + 1}`,
      );
      const beforeReview = Promise.withResolvers();
      const openReview = Promise.withResolvers();
      const finishChild = Promise.withResolvers();
      let rootId: number;
      let childId: number;
      let runId: number;
      let resumedPrompt: string | undefined;
      let toolRan = false;
      let otherAfterToolsRan = false;
      let received: string | undefined;
      const release = native("defineSignal")({
        name: "fixture.release-review",
        version: 1,
        schema: { type: "null" },
      });
      const review = native("defineTask")({
        name: "fixture.review-guidance",
        version: 1,
        initial: () => ({ phase: "pause" }),
        phases: {
          pause: (_task: unknown, runtime: unknown, context: unknown) =>
            callAsyncMethod(
              runtime,
              "commit",
              () => ({
                status: "sleeping",
                checkpoint: { phase: "decide" },
                signals: [callMethod(release, "key", "review")],
              }),
              context,
            ),
          decide: (_task: unknown, runtime: unknown, context: unknown) =>
            callAsyncMethod(
              runtime,
              "commit",
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: { continue: decision } },
              }),
              context,
            ),
        },
        abort: (_task: unknown, runtime: unknown, context: unknown) =>
          callAsyncMethod(
            runtime,
            "commit",
            () => ({
              status: "terminal",
              outcome: { status: "aborted" },
            }),
            context,
          ),
      });
      const otherAfterTools = native("defineTask")({
        name: "fixture.other-after-tools",
        version: 1,
        initial: () => ({ phase: "done" }),
        phases: {
          done: (_task: unknown, runtime: unknown, context: unknown) => {
            otherAfterToolsRan = true;
            return callAsyncMethod(
              runtime,
              "commit",
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: null },
              }),
              context,
            );
          },
        },
      });
      const extension = native("defineExtension")({
        name: "fixture.review-host",
        tasks: [review, otherAfterTools],
        tools: [
          native("defineTool")({
            name: tool,
            description: "Create a native tool-round boundary",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            execute: () => {
              toolRan = true;
              return { output: [{ type: "text", text: "boundary reached" }] };
            },
          }),
        ],
        hooks: [
          native("hook")(durable["GenerationTask"], {
            onYield: async (answer: unknown) => {
              if (messageText(answer) !== draft) {
                return;
              }
              if (keep) {
                beforeReview.resolve(undefined);
                await openReview.promise;
              }
              return { kind: "tasks", tasks: [native("hookTask")(review, null)] };
            },
            afterTools: (_assistant: unknown, _results: unknown, api: unknown) =>
              keep && getProp(api, "conversationId") === childId
                ? { tasks: [native("hookTask")(otherAfterTools, null)] }
                : undefined,
          }),
        ],
      });
      const opened = await openDurableHarness(host, {
        extensions: [extension],
        extensionOptions: scenario === "stop" ? {} : { harness: undefined },
        steeringMode: "all",
        responses: createRoutedResponder(async (request) => {
          const prompt = latestUserText(request);
          const childPrimary = actorInputText(host, primary, "parent", rootId);
          const toolResult = lastNonSystemMessage(request)?.["role"] === "toolResult";
          if (!toolResult && prompt.startsWith("queue: ")) {
            return makeToolCallMessage(helpers, [
              ["agent_runs", { action: "continue", runId, prompt: prompt.slice("queue: ".length) }],
            ]);
          }
          switch (toolResult ? "" : prompt) {
            case "delegate review fixture":
              return makeToolCallMessage(helpers, [["delegate", { task: primary }]]);
            case "send kept fixture":
              return makeToolCallMessage(helpers, [
                ["intercom", { action: "send", to: childId, message: kept }],
              ]);
            case "stop reviewed child":
              return makeToolCallMessage(helpers, [["agent_runs", { action: "stop", runId }]]);
          }
          if (prompt === childPrimary && !toolRan) {
            return makeTextMessage(helpers, draft);
          }
          if (allUserText(request).split("\n---\n").includes(childPrimary)) {
            if (scenario === "without tools") {
              if (prompt !== actorInputText(host, decision, "extension")) {
                received ??= allUserText(request);
              }
              return makeTextMessage(helpers, "done");
            }
            if (!toolRan) {
              resumedPrompt = prompt;
              return makeToolCallMessage(helpers, [[tool, {}]]);
            }
            received ??= allUserText(request);
            await finishChild.promise;
          }
          return makeTextMessage(helpers, "done");
        }),
      });
      try {
        const { root, harness } = opened;
        rootId = assertNumber(getProp(root, "id"), "review fixture parent conversation");
        async function invoke(prompt: string, name: string) {
          assert.equal((await submitAndWait(host, root, prompt))["status"], "done");
          const result = findToolResults(await allConversationEntries(host, root), name).at(-1);
          assert.ok(result);
          assert.notEqual(result["isError"], true);
          return parseToolResultMessageJson(result, name);
        }
        const delegated = await invoke("delegate review fixture", "delegate");
        childId = assertNumber(delegated["conversationId"], "delegated child");
        runId = assertNumber(delegated["runId"], "delegated run");
        const snapshot = (name: string) =>
          callAsyncMethod(harness, "snapshot", durable[name], childId, ctx);
        const [primaryId] = assertArray(
          getProp(getProp(await snapshot("LiveDoc"), "run"), "inputs"),
          "primary input",
        );
        let keptId: number | undefined;
        if (keep) {
          await beforeReview.promise;
          const result = await invoke("send kept fixture", "intercom");
          assert.equal(result["status"], "sent");
          keptId = assertNumber(result["submissionId"], "kept receipt");
          openReview.resolve(undefined);
        }
        let reviewId: number | undefined;
        await pollUntil(
          async () => {
            const yielded = getProp(getProp(await snapshot("LiveDoc"), "run"), "yield");
            const task = getProp(getProp(yielded, "tasks"), "0");
            if (typeof task !== "number") {
              return false;
            }
            const record = await callAsyncMethod(harness, "getTask", task, ctx);
            if (getProp(getProp(record, "state"), "status") !== "sleeping") {
              return false;
            }
            reviewId = task;
            return true;
          },
          "parked review",
          5_000,
        );
        assert.ok(reviewId !== undefined);
        for (const prompt of guidance) {
          assert.equal((await invoke(`queue: ${prompt}`, "agent_runs"))["status"], "queued");
        }
        const parkedInbox = JSON.stringify(await snapshot("InboxDoc"));
        assert.ok(guidance.every((prompt) => !parkedInbox.includes(prompt)));
        if (scenario === "stop") {
          assert.equal((await invoke("stop reviewed child", "agent_runs"))["status"], "stopping");
          const reporter = await callAsyncMethod(
            harness,
            "waitForTask",
            delegated["reporterId"],
            ctx,
          );
          assert.equal(
            getProp(getProp(getProp(getProp(reporter, "state"), "outcome"), "result"), "status"),
            "aborted",
          );
          assert.equal(getProp(await snapshot("LiveDoc"), "run"), undefined);
          assert.equal(toolRan, false);
          assert.deepEqual(opened.reports, []);
          return;
        }
        assert.equal(
          await callAsyncMethod(harness, "signal", reviewId, release, "review", null, ctx),
          "delivered",
        );
        const queuedText = guidance
          .map((prompt) => actorInputText(host, prompt, "parent", rootId))
          .join("\n---\n");
        if (scenario === "without tools") {
          await pollUntil(() => received !== undefined, "guidance after the final boundary", 5_000);
          assert.equal(received?.endsWith(queuedText), true, received);
          assert.equal(toolRan, false);
          await callAsyncMethod(harness, "waitForTask", delegated["reporterId"], ctx);
          assert.deepEqual(opened.reports, []);
          return;
        }
        await pollUntil(() => received !== undefined, "first post-tool request", 5_000);
        assert.equal(otherAfterToolsRan, keep);
        assert.equal(
          resumedPrompt,
          keep
            ? actorInputText(host, `Intercom from ${rootId}: ${kept}`, "parent", rootId)
            : actorInputText(host, decision, "extension"),
        );
        assert.equal(received?.endsWith(queuedText), true, received);
        const activeInputs = assertArray(
          getProp(getProp(await snapshot("LiveDoc"), "run"), "inputs"),
          "resumed live inputs",
        );
        assert.ok(activeInputs.includes(keptId ?? primaryId));
        finishChild.resolve(undefined);
        await callAsyncMethod(harness, "waitForTask", delegated["reporterId"], ctx);
        assert.deepEqual(opened.reports, []);
      } finally {
        openReview.resolve(undefined);
        finishChild.resolve(undefined);
        await opened.close();
      }
    });
  }
}
