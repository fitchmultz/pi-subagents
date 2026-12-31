import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { DurableContext } from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { createRoamCardHarness } from "../support/roam-card-harness.ts";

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
    let pageKind: unknown;
    let switchesPage: unknown;
    let translations: unknown;
    assert.ok(typeof webMod["default"] === "function");
    Reflect.apply(webMod["default"], undefined, [
      {},
      {
        capturePage(kind: unknown, page: unknown) {
          pageKind = kind;
          switchesPage = page;
        },
        contribute(_registry: unknown, value: unknown) {
          translations = value;
        },
      },
    ]);
    assert.ok(isRecord(pageKind) && isRecord(switchesPage));
    assert.equal(pageKind["name"], "fitchmultz.subagents.tools");
    assert.deepEqual(switchDeclaration, [["delegate", "agent_runs", "intercom"], "Pi Subagents"]);
    assert.deepEqual(switchesPage["switches"], ["delegate", "agent_runs", "intercom"]);
    assert.ok(isRecord(switchesPage["labels"]));
    assert.deepEqual(Object.keys(switchesPage["labels"]), ["delegate", "agent_runs", "intercom"]);
    const note = switchesPage["note"];
    assert.ok(isRecord(note) && typeof note["key"] === "string");
    const noteKey = note["key"];
    assert.ok(isUnknownArray(translations));
    const entries = translations.map((entry) => {
      assert.ok(
        isRecord(entry) && isRecord(entry["messages"]) && typeof entry["locale"] === "string",
      );
      return [entry["locale"], entry["messages"]] as const;
    });
    assert.deepEqual(
      entries.map(([locale]) => locale),
      ["en", "de"],
    );
    const catalogs = new Map(entries);
    const en = catalogs.get("en");
    const de = catalogs.get("de");
    assert.ok(en !== undefined && de !== undefined);
    assert.ok(Object.hasOwn(en, noteKey));
    assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
    assert.equal(Object.hasOwn(en, "answered"), false);
    const callMessage = (
      catalog: Record<string, unknown>,
      key: string,
      ...args: unknown[]
    ): string => {
      const entry = catalog[key];
      assert.ok(typeof entry === "function");
      return String(Reflect.apply(entry, undefined, args));
    };
    assert.equal(callMessage(en, "managed", 1, "first"), "Used subagent controls");
    assert.equal(callMessage(en, "managed", 3, "later"), "used subagent controls 3 times");
    assert.equal(callMessage(en, "communicated", 1, "first"), "Used Intercom");
    assert.equal(callMessage(en, "communicated", 3, "later"), "used Intercom 3 times");
    assert.equal(callMessage(de, "managed", 1, "first"), "Subagenten-Steuerung genutzt");
    assert.equal(callMessage(de, "managed", 3, "later"), "Subagenten-Steuerung 3-mal genutzt");
    assert.equal(callMessage(de, "communicated", 1, "first"), "Intercom genutzt");
    assert.equal(callMessage(de, "communicated", 3, "later"), "Intercom 3-mal genutzt");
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
    "worker registers delegated children without reading unfollowed subagents.value, passes explicit tools, retries fallback, and syncs model/tools",
    async () => {
      const registerChild = capturedOptions.registerChild;
      const syncChildModel = capturedOptions.syncChildModel;
      assert.ok(registerChild !== undefined && syncChildModel !== undefined);
      const ctx: DurableContext & { readonly telemetry: object; readonly value: unknown } = {
        abortSignal: undefined,
        telemetry: {},
        value: () => undefined,
      };
      const addCalls: Record<string, unknown>[] = [];
      const setModelCalls: Record<string, unknown>[] = [];
      const setToolsCalls: Record<string, unknown>[] = [];
      const existingSubagents: { conversation: string; name: string }[] = [];
      let failFirstTaken = false;
      let failAlreadyRegistered = false;
      let failModelValidation = false;
      let failUnexpected = false;
      let failMissingConversation = false;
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
          if (failUnexpected) {
            throw new Error("boom");
          }
          if (failAlreadyRegistered) {
            throw new Error("sessions: conversation 55 is a subagent already");
          }
          if (failModelValidation && ("model" in input || "location" in input)) {
            throw new Error("sessions: model is not available in this session");
          }
          if (
            existingSubagents.some((row) => row.name === input["name"]) ||
            (failFirstTaken && input["name"] === "race-name")
          ) {
            if (input["name"] === "race-name") {
              failFirstTaken = false;
            }
            throw Object.assign(
              new Error(`sessions: a subagent named ${String(input["name"])} exists already`),
              {
                details: { message: { key: "agentNameTaken" } },
              },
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
          if (failMissingConversation) {
            throw Object.assign(new Error("This conversation isn't one of this session's."), {
              details: { message: { key: "noConversation" } },
            });
          }
          if (failUnexpected) {
            throw new Error("sync boom");
          }
          setModelCalls.push(input);
          return null;
        },
        setTools: async (input: Record<string, unknown>) => {
          if (failMissingConversation) {
            throw Object.assign(new Error("This conversation isn't one of this session's."), {
              details: { message: { key: "noConversation" } },
            });
          }
          if (failUnexpected) {
            throw new Error("tools sync boom");
          }
          setToolsCalls.push(input);
          return null;
        },
      });
      const prevHarness = workerState.harness;
      const errorsBefore = restoreErrors.length;
      try {
        // 1) Registers child with name, resolved model, persistence, location, forkedAt, and explicit tools
        //    without touching unfollowed agent.subagents.value.
        workerState.harness = {
          closing: false,
          objects: {
            here: { info: { value: { workspace: "ws-1" } } },
            agent: makeAgent(["read", "spawn", "configure"]),
          },
        };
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
        assert.deepEqual(addCalls, [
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

        // 2) Duplicate name triggers server agentNameTaken and retries with -runId; "main" avoided; race retried.
        await registerChild(
          { runId: 11, conversationId: 43, name: "recon-roam", label: "recon-roam" },
          ctx,
        );
        assert.equal(addCalls.at(-1)?.name, "recon-roam-11");

        await registerChild({ runId: 12, conversationId: 44, name: "main", label: "main" }, ctx);
        assert.equal(addCalls.at(-1)?.name, "main-12");

        failFirstTaken = true;
        await registerChild(
          { runId: 13, conversationId: 45, name: "race-name", label: "race-name" },
          ctx,
        );
        assert.equal(addCalls.at(-1)?.name, "race-name-13");

        // 3) Model/location validation failure retries once without model/location so child still registers.
        failModelValidation = true;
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
        failModelValidation = false;
        assert.deepEqual(addCalls.at(-1), {
          conversation: "59",
          name: "hidden-model-child",
          forkedAt: 3,
          tools: ["read", "intercom"],
        });
        assert.equal(restoreErrors.length, errorsBefore);

        // 4) >200-char names clamped cleanly to <=200 chars.
        await registerChild(
          { runId: 14, conversationId: 46, name: "x".repeat(250), label: "x".repeat(250) },
          ctx,
        );
        assert.equal(String(addCalls.at(-1)?.name).length, 200);

        // 5) Already registered conversation is idempotent without error report.
        failAlreadyRegistered = true;
        await registerChild({ runId: 15, conversationId: 55, name: "dup-conv" }, ctx);
        failAlreadyRegistered = false;
        assert.equal(restoreErrors.length, errorsBefore);

        // 6) Missing spawn tick or missing agent falls back gracefully without throwing.
        workerState.harness = {
          closing: false,
          objects: {
            here: { info: { value: { workspace: "ws-1" } } },
            agent: makeAgent(["read"]),
          },
        };
        const countBefore = addCalls.length;
        await registerChild({ runId: 16, conversationId: 56, name: "no-spawn" }, ctx);
        assert.equal(addCalls.length, countBefore);

        workerState.harness = {
          closing: false,
          objects: { here: { info: { value: { workspace: "ws-1" } } } },
        };
        await registerChild({ runId: 17, conversationId: 57, name: "no-agent" }, ctx);
        assert.equal(addCalls.length, countBefore);

        // 7) syncChildModel updates AgentKind.setModel (preserving persistence only when defined)
        //    and AgentKind.setTools, ignoring unregistered conversations.
        workerState.harness = {
          closing: false,
          objects: {
            here: { info: { value: { workspace: "ws-1" } } },
            agent: makeAgent(["read", "spawn", "configure"]),
          },
        };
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
        assert.deepEqual(setModelCalls, [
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
        assert.deepEqual(setToolsCalls, [
          {
            conversation: "42",
            tools: ["read", "edit", "intercom"],
          },
        ]);

        // When persistence fields are omitted, ModelChoice does not include those keys.
        await syncChildModel(
          {
            conversationId: 42,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            thinking: "low",
          },
          ctx,
        );
        const secondModel = setModelCalls[1]?.model;
        assert.ok(isRecord(secondModel));
        assert.equal(Object.hasOwn(secondModel, "persistence"), false);
        assert.equal(Object.hasOwn(secondModel, "renewPersistentDeadline"), false);

        failMissingConversation = true;
        await syncChildModel(
          {
            conversationId: 99,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            tools: ["read"],
          },
          ctx,
        );
        failMissingConversation = false;
        assert.equal(restoreErrors.length, errorsBefore);

        // 8) Unexpected server errors are reported via reportError without breaking delegation/continue.
        failUnexpected = true;
        await registerChild({ runId: 18, conversationId: 58, name: "err-child" }, ctx);
        await syncChildModel(
          {
            conversationId: 42,
            model: { provider: "prov-2", modelId: "gemini-4-neon" },
            tools: ["read"],
          },
          ctx,
        );
        failUnexpected = false;
        assert.equal(restoreErrors.length, errorsBefore + 3);
      } finally {
        workerState.harness = prevHarness;
        restoreErrors.length = errorsBefore;
      }
    },
  );
});
