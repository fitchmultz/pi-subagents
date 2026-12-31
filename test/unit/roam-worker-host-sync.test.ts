import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { DurableContext } from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { createRoamCardHarness } from "../support/roam-card-harness.ts";
import { captureRoamWebFacet } from "../support/roam-web-copy.ts";

function createMockRoamAgent() {
  const addCalls: Record<string, unknown>[] = [];
  const setModelCalls: Record<string, unknown>[] = [];
  const setToolsCalls: Record<string, unknown>[] = [];
  const existingSubagents: { conversation: string; name: string }[] = [];
  const flags = {
    failFirstTaken: false,
    failAlreadyRegistered: false,
    failModelValidation: false,
    failUnexpected: false,
    failMissingConversation: false,
  };
  const makeAgent = (ticks: readonly string[]) => ({
    granted: new Set(ticks),
    subagents: {
      get value() {
        // Matches real Chord Followed member behavior when AgentKind is held without follow.
        throw Object.assign(
          new Error("subagents: a followed member has a value only while something follows it"),
          { code: "not_ready" },
        );
      },
    },
    addAgent: async (input: Record<string, unknown>) => {
      if (flags.failUnexpected) {
        throw new Error("boom");
      }
      if (flags.failAlreadyRegistered) {
        throw new Error("sessions: conversation 55 is a subagent already");
      }
      if (flags.failModelValidation && ("model" in input || "location" in input)) {
        throw new Error("sessions: model is not available in this session");
      }
      if (
        existingSubagents.some((row) => row.name === input["name"]) ||
        (flags.failFirstTaken && input["name"] === "race-name")
      ) {
        if (input["name"] === "race-name") {
          flags.failFirstTaken = false;
        }
        throw Object.assign(
          new Error(`sessions: a subagent named ${String(input["name"])} exists already`),
          { details: { message: { key: "agentNameTaken" } } },
        );
      }
      addCalls.push(input);
      existingSubagents.push({
        conversation: String(input["conversation"]),
        name: String(input["name"]),
      });
      return null;
    },
    setModel: async (input: Record<string, unknown>) => {
      if (flags.failMissingConversation) {
        throw Object.assign(new Error("This conversation isn't one of this session's."), {
          details: { message: { key: "noConversation" } },
        });
      }
      if (flags.failUnexpected) {
        throw new Error("sync boom");
      }
      setModelCalls.push(input);
      return null;
    },
    setTools: async (input: Record<string, unknown>) => {
      if (flags.failMissingConversation) {
        throw Object.assign(new Error("This conversation isn't one of this session's."), {
          details: { message: { key: "noConversation" } },
        });
      }
      if (flags.failUnexpected) {
        throw new Error("tools sync boom");
      }
      setToolsCalls.push(input);
      return null;
    },
  });
  return { addCalls, setModelCalls, setToolsCalls, flags, makeAgent };
}

nodeTest("Roam facets register switches, settings, and child host sync", async (t) => {
  const harness = await createRoamCardHarness(t);
  const {
    capturedOptions,
    lockDiffs,
    management,
    part,
    registration,
    restoreErrors,
    switchDeclaration,
    webMod,
    workerState,
  } = harness;
  const ctx: DurableContext & { readonly telemetry: object; readonly value: unknown } = {
    abortSignal: undefined,
    telemetry: {},
    value: () => undefined,
  };
  const setAgent = (agent: unknown) => {
    workerState.harness = {
      closing: false,
      objects: {
        here: { info: { value: { workspace: "ws-1" } } },
        ...(agent === undefined ? {} : { agent }),
      },
    };
  };

  await t.test(
    "nearest switches filter only the selected tools and leave lifecycle installed",
    async () => {
      const configurePart = part;
      assert.ok(typeof configurePart === "function");
      const extension = () => {
        assert.ok(isRecord(registration) && isUnknownArray(registration["value"]));
        const installed = registration["value"][0];
        assert.ok(isRecord(installed));
        assert.equal(installed["name"], "fitchmultz.subagents");
        return installed;
      };
      const lifecycle = extension();
      assert.ok(isRecord(management));
      assert.equal(management["scope"], "main");
      assert.deepEqual(lifecycle["tools"], []);
      assert.equal(Object.hasOwn(lifecycle, "namespace"), false);
      assert.ok(isUnknownArray(lifecycle["hooks"]) && lifecycle["hooks"].length > 0);
      const tasks: unknown = lifecycle["tasks"];
      assert.ok(isUnknownArray(tasks));
      assert.deepEqual(
        tasks.map((task) => {
          assert.ok(isRecord(task) && isRecord(task["definition"]));
          return task["definition"]["name"];
        }),
        [
          "fitchmultz.subagents.anchor",
          "fitchmultz.subagents.reporter",
          "fitchmultz.subagents.review-guidance",
        ],
      );

      const names = [
        "fitchmultz__subagents__tools__delegate",
        "fitchmultz__subagents__tools__agent_runs",
        "fitchmultz__subagents__tools__intercom",
      ];
      const hold = (thing: string, disabled: string[], use = true) => ({
        thing,
        granted: new Set(use ? ["use"] : []),
        ref: {
          state: { value: { kind: "live" } },
          granted: new Set(use ? ["use"] : []),
          disabled: { value: disabled },
        },
      });
      const selected = (...things: ReturnType<typeof hold>[]) => {
        const result: unknown = Reflect.apply(configurePart, undefined, [things]);
        assert.ok(isRecord(result));
        assert.equal(result["tools"], undefined, "the settings kind must not own the direct tools");
        const installed = extension();
        assert.equal(installed["hooks"], lifecycle["hooks"]);
        assert.equal(installed["tasks"], lifecycle["tasks"]);
        const offered = installed["tools"];
        assert.ok(isUnknownArray(offered));
        const tools = offered.map((tool) => {
          assert.ok(isRecord(tool));
          return tool;
        });
        return { tools, kindTools: result["kindTools"] };
      };
      const global = hold("global", []);
      const project = hold("project", []);
      assert.deepEqual(
        selected(global).tools.map((tool) => tool["name"]),
        names,
      );
      const namespace = extension()["namespace"];
      assert.ok(isRecord(namespace));
      assert.equal(management["description"], namespace["description"]);
      for (const [index, key] of ["delegate", "agent_runs", "intercom"].entries()) {
        project.ref.disabled.value = [key];
        assert.deepEqual(
          selected(global, project).tools.map((tool) => tool["name"]),
          names.filter((_, i) => i !== index),
        );
      }
      project.ref.disabled.value = ["manage"];
      const visible = selected(global, project);
      assert.deepEqual(
        visible.tools.map((tool) => tool["name"]),
        names,
      );
      assert.equal(visible.kindTools, "withheld");
      const intercom = visible.tools.find((tool) => tool["name"] === names[2]);
      assert.ok(typeof intercom?.["execute"] === "function");
      project.ref.disabled.value.push("intercom");
      await assert.rejects(
        Promise.resolve(Reflect.apply(intercom["execute"], undefined, [{}, {}, {}])),
        /intercom is switched off here/,
      );
      project.ref.disabled.value = ["delegate", "agent_runs", "intercom", "manage"];
      assert.deepEqual(selected(global, project), { tools: [], kindTools: "withheld" });
      assert.equal(Object.hasOwn(extension(), "namespace"), false);
      assert.deepEqual(selected(global, hold("ungranted", [], false)).tools, []);
      assert.deepEqual(selected().tools, []);
    },
  );

  await t.test("registers separate Pi Subagents settings with English and German copy", () => {
    const { pageKind, switchesPage, catalogs, copy } = captureRoamWebFacet(webMod);
    assert.equal(pageKind["name"], "fitchmultz.subagents.tools");
    assert.deepEqual(switchDeclaration, [["delegate", "agent_runs", "intercom"], "Pi Subagents"]);
    assert.deepEqual(switchesPage["switches"], ["delegate", "agent_runs", "intercom"]);
    assert.ok(isRecord(switchesPage["labels"]));
    assert.deepEqual(Object.keys(switchesPage["labels"]), ["delegate", "agent_runs", "intercom"]);
    const note = switchesPage["note"];
    assert.ok(isRecord(note) && typeof note["key"] === "string");
    assert.deepEqual([...catalogs.keys()], ["en", "de"]);
    const en = catalogs.get("en");
    const de = catalogs.get("de");
    assert.ok(en !== undefined && de !== undefined);
    assert.ok(Object.hasOwn(en, note["key"]));
    assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
    for (const [locale, key, count, place, expected] of [
      ["en", "managed", 1, "first", "Used subagent controls"],
      ["en", "managed", 3, "later", "used subagent controls 3 times"],
      ["en", "communicated", 1, "first", "Used Intercom"],
      ["en", "communicated", 3, "later", "used Intercom 3 times"],
      ["de", "managed", 1, "first", "Subagenten-Steuerung genutzt"],
      ["de", "managed", 3, "later", "Subagenten-Steuerung 3-mal genutzt"],
      ["de", "communicated", 1, "first", "Intercom genutzt"],
      ["de", "communicated", 3, "later", "Intercom 3-mal genutzt"],
    ] as const) {
      assert.equal(copy(locale, key, count, place), expected);
    }
  });

  await t.test("settings reads and lock checks normalize legacy switches", async () => {
    const server: unknown = await import("../../roam/server.ts");
    assert.ok(isRecord(server) && typeof server["default"] === "function");
    let definitions: unknown;
    let serveStore: unknown;
    Reflect.apply(server["default"], undefined, [
      {
        serve(_store: unknown, setup: unknown) {
          serveStore = setup;
        },
        captureServer(_kind: unknown, options: unknown) {
          definitions = options;
        },
      },
    ]);
    assert.ok(isRecord(definitions) && typeof definitions["implement"] === "function");
    const policy = definitions["policy"];
    assert.ok(
      isRecord(policy) &&
        isRecord(policy["value"]) &&
        typeof policy["value"]["read"] === "function",
    );
    const thing = "legacy-switches";
    const doc = { disabled: ["manage", "intercom", "delegate", "intercom"] };
    assert.ok(typeof serveStore === "function");
    const store: unknown = Reflect.apply(serveStore, undefined, [
      {},
      {
        document: () => ({ at: () => ({ value: doc }), get: async () => doc }),
        tx: (change: (tx: unknown) => Promise<unknown>) =>
          change({ draft: async () => doc, check: (check: () => void) => check() }),
      },
    ]);
    const members: unknown = Reflect.apply(definitions["implement"], undefined, [
      {
        thing,
        self: {
          get: () => store,
          derive: (
            sources: readonly { readonly value: unknown }[],
            map: (values: unknown[]) => unknown,
          ) => ({ value: map(sources.map(({ value }) => value)) }),
        },
      },
    ]);
    assert.ok(isRecord(members) && typeof members["disabled"] === "function");
    const disabled = ["delegate", "intercom", "manage"];
    assert.deepEqual(Reflect.apply(members["disabled"], undefined, []), { value: disabled });
    assert.deepEqual(
      await Reflect.apply(policy["value"]["read"], undefined, [thing, { get: async () => store }]),
      { disabled },
    );
    assert.ok(typeof members["switchTool"] === "function");
    assert.deepEqual(
      await Reflect.apply(members["switchTool"], undefined, [{ tool: "intercom", on: false }, {}]),
      disabled,
    );
    assert.deepEqual(lockDiffs, [[{ field: "disabled", from: disabled, to: disabled }]]);
  });

  await t.test(
    "worker registers delegated children without reading unfollowed subagents.value and retries collisions or validation fallback",
    async () => {
      const registerChild = capturedOptions.registerChild;
      assert.ok(registerChild !== undefined);
      const mock = createMockRoamAgent();
      const prevHarness = workerState.harness;
      const errorsBefore = restoreErrors.length;
      try {
        setAgent(mock.makeAgent(["read", "spawn", "configure"]));
        await registerChild(
          {
            runId: 10,
            conversationId: 42,
            name: "agent-42",
            label: "recon-roam",
            model: { provider: "prov-uuid", modelId: "deepseek-v4" },
            thinking: "max",
            persistence: "persistent",
            renewPersistentDeadline: true,
            tools: ["read", "grep", "intercom"],
            forkedAt: 7,
            location: { machine: "m1", folder: "/work" },
          },
          ctx,
        );
        assert.deepEqual(mock.addCalls, [
          {
            conversation: "42",
            name: "recon-roam",
            forkedAt: 7,
            tools: ["read", "grep", "intercom"],
            model: {
              provider: "prov-uuid",
              model: "deepseek-v4",
              thinking: "max",
              persistence: "persistent",
              renewPersistentDeadline: true,
            },
            location: { machine: "m1", folder: "/work" },
          },
        ]);

        // Duplicate name, reserved "main", and race collisions retry with -runId.
        await registerChild(
          { runId: 11, conversationId: 43, name: "recon-roam", label: "recon-roam" },
          ctx,
        );
        assert.equal(mock.addCalls.at(-1)?.["name"], "recon-roam-11");
        await registerChild({ runId: 12, conversationId: 44, name: "main", label: "main" }, ctx);
        assert.equal(mock.addCalls.at(-1)?.["name"], "main-12");
        mock.flags.failFirstTaken = true;
        await registerChild(
          { runId: 13, conversationId: 45, name: "race-name", label: "race-name" },
          ctx,
        );
        assert.equal(mock.addCalls.at(-1)?.["name"], "race-name-13");

        // Model/location validation failure retries once with the base payload.
        mock.flags.failModelValidation = true;
        await registerChild(
          {
            runId: 19,
            conversationId: 59,
            name: "hidden-model-child",
            model: { provider: "prov-hidden", modelId: "pinned-model" },
            thinking: "high",
            tools: ["read", "intercom"],
            forkedAt: 3,
            location: { machine: "m1", folder: "/pending" },
          },
          ctx,
        );
        mock.flags.failModelValidation = false;
        assert.deepEqual(mock.addCalls.at(-1), {
          conversation: "59",
          name: "hidden-model-child",
          forkedAt: 3,
          tools: ["read", "intercom"],
        });

        // >200-char names clamp cleanly; already-registered conversations are idempotent.
        await registerChild(
          { runId: 14, conversationId: 46, name: "x".repeat(250), label: "x".repeat(250) },
          ctx,
        );
        assert.equal(String(mock.addCalls.at(-1)?.["name"]).length, 200);
        mock.flags.failAlreadyRegistered = true;
        await registerChild({ runId: 15, conversationId: 55, name: "dup-conv" }, ctx);
        mock.flags.failAlreadyRegistered = false;
        assert.equal(restoreErrors.length, errorsBefore);

        // Missing spawn tick or agent is a no-op; unexpected errors report without throwing.
        const countBefore = mock.addCalls.length;
        setAgent(mock.makeAgent(["read"]));
        await registerChild({ runId: 16, conversationId: 56, name: "no-spawn" }, ctx);
        setAgent(undefined);
        await registerChild({ runId: 17, conversationId: 57, name: "no-agent" }, ctx);
        assert.equal(mock.addCalls.length, countBefore);

        setAgent(mock.makeAgent(["read", "spawn", "configure"]));
        mock.flags.failUnexpected = true;
        await registerChild({ runId: 18, conversationId: 58, name: "err-child" }, ctx);
        assert.equal(restoreErrors.length, errorsBefore + 1);
      } finally {
        workerState.harness = prevHarness;
        restoreErrors.length = errorsBefore;
      }
    },
  );

  await t.test(
    "worker syncs child models and tools, omits undefined persistence keys, and handles errors",
    async () => {
      const syncChildModel = capturedOptions.syncChildModel;
      assert.ok(syncChildModel !== undefined);
      const mock = createMockRoamAgent();
      const prevHarness = workerState.harness;
      const errorsBefore = restoreErrors.length;
      try {
        setAgent(mock.makeAgent(["read", "spawn", "configure"]));
        await syncChildModel(
          {
            conversationId: 42,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            thinking: "high",
            persistence: "standard",
            renewPersistentDeadline: false,
            tools: ["read", "edit", "intercom"],
          },
          ctx,
        );
        assert.deepEqual(mock.setModelCalls, [
          {
            conversation: "42",
            model: {
              provider: "prov-2",
              model: "gemini-4-neon",
              thinking: "high",
              persistence: "standard",
              renewPersistentDeadline: false,
            },
          },
        ]);
        assert.deepEqual(mock.setToolsCalls, [
          { conversation: "42", tools: ["read", "edit", "intercom"] },
        ]);

        await syncChildModel(
          {
            conversationId: 42,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            thinking: "low",
          },
          ctx,
        );
        const secondModel = mock.setModelCalls[1]?.["model"];
        assert.ok(isRecord(secondModel));
        assert.equal(Object.hasOwn(secondModel, "persistence"), false);
        assert.equal(Object.hasOwn(secondModel, "renewPersistentDeadline"), false);

        mock.flags.failMissingConversation = true;
        await syncChildModel(
          {
            conversationId: 99,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            tools: ["read"],
          },
          ctx,
        );
        mock.flags.failMissingConversation = false;
        assert.equal(restoreErrors.length, errorsBefore);

        mock.flags.failUnexpected = true;
        await syncChildModel(
          {
            conversationId: 42,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            tools: ["read"],
          },
          ctx,
        );
        assert.equal(restoreErrors.length, errorsBefore + 2);
      } finally {
        workerState.harness = prevHarness;
        restoreErrors.length = errorsBefore;
      }
    },
  );
});
