import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { posix } from "node:path";
import { test as nodeTest } from "node:test";
import type { Run } from "../../src/durable/state.ts";
import type { ModelReference } from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { createRoamCardHarness } from "../support/roam-card-harness.ts";

nodeTest("Roam worker resolves host locations, model choices, and restarts", async (t) => {
  const harness = await createRoamCardHarness(t);
  const { capturedOptions, part, providersPart, registration, restoreErrors, workerState } =
    harness;
  const modelThinkingLevel = capturedOptions.modelThinkingLevel;
  assert.ok(modelThinkingLevel);
  assert.equal(modelThinkingLevel("vendor", "target"), undefined);
  workerState.settings = {
    known: true,
    model: { provider: "vendor", model: "target", thinking: "low" },
  };
  assert.equal(modelThinkingLevel("vendor", "target"), "low");
  assert.equal(modelThinkingLevel("vendor", "other"), undefined);

  const placement = capturedOptions.hostLocation;
  assert.ok(placement);
  const context = { telemetry: {}, value: {}, abortSignal: new AbortController().signal };
  const parent = { machine: "remote", folder: "/projects/parent" };
  const prepare = (cwd: string) => placement.prepare({ parentConversationId: 1, cwd }, context);
  await assert.rejects(prepare("~/work"), /This host inherits its location/u);
  let home = "/remote/home";
  const pathCalls: string[] = [];
  let suffixError = false;
  workerState.harness = {
    moveLocation: () => assert.fail("prepare must not move the conversation"),
    location: () => parent,
    env: () => ({
      absolutePath: (path: string) => {
        pathCalls.push(path);
        if (path === "~") {
          return { ok: true, value: home };
        }
        if (suffixError) {
          return { ok: false, error: new Error("missing path") };
        }
        const value = path.startsWith("~/")
          ? posix.resolve(home, path.slice(2))
          : posix.resolve(parent.folder, path);
        return { ok: true, value };
      },
    }),
  };
  assert.deepEqual(await prepare("~/work"), { machine: "remote", folder: "/remote/home/work" });
  assert.deepEqual(await prepare("~\\sub\\work"), {
    machine: "remote",
    folder: "/remote/home/sub/work",
  });
  assert.deepEqual(await prepare("~"), { machine: "remote", folder: "/remote/home" });
  assert.deepEqual(await prepare("../work"), { machine: "remote", folder: "/projects/work" });
  await t.test("rejects an unresolved remote home before resolving any suffix", async () => {
    for (const unresolved of ["/projects/parent/~", "~"]) {
      home = unresolved;
      pathCalls.length = 0;
      await assert.rejects(prepare("~\\work"), /working machine did not resolve its home folder/u);
      assert.deepEqual(pathCalls, ["~"]);
    }
  });
  await t.test(
    "B7a-23: throws suffix-specific error when bare ~ resolves but ~/suffix fails",
    async () => {
      home = "/remote/home";
      suffixError = true;
      try {
        await assert.rejects(
          prepare("~/missing-dir"),
          /Could not resolve "~\/missing-dir" on this working machine\. Use an absolute path for cwd\./u,
        );
      } finally {
        suffixError = false;
      }
    },
  );
  parent.folder = "/Users";
  home = "/Users/mitch";
  assert.deepEqual(await prepare("~/../Shared"), { machine: "remote", folder: "/Users/Shared" });

  await t.test(
    "the Roam provider adapter resolves model choices and restores a restarted worker",
    async (modelsTest) => {
      const { resolveModel, prepareModels } = capturedOptions;
      assert.ok(resolveModel && prepareModels);
      const captureProviders = providersPart;
      assert.ok(typeof captureProviders === "function" && typeof part === "function");
      const google = "01a2c343-26c5-7510-9e5b-954d010a969f";
      const rotate = "01a2c343-26c5-7510-9e5b-954d010a9700";
      const denied = "01a2c343-26c5-7510-9e5b-954d010a9701";
      const rows = [
        { provider: google, name: "Google Gemini", fileKey: "google-team" },
        { provider: rotate, name: "ChatGPT Rotate" },
      ];
      const granted = new Set(["use"]);
      const state = { value: { kind: "live" } };
      const models = {
        watch: () => ({
          value: {
            rows: [
              { model: "main", reasoning: false },
              { model: "second", reasoning: true },
              { model: "literal:high", reasoning: false },
            ],
          },
          stop() {},
        }),
      };
      const held = [
        {
          thing: google,
          kind: "pi.providers.google",
          granted,
          ref: {
            state,
            granted,
            models,
            info: {
              value: {
                status: "signedIn",
                providerName: "Google",
                providerType: "google",
              },
            },
          },
        },
        {
          thing: rotate,
          kind: "fitchmultz.chatgpt-rotate",
          granted,
          ref: {
            state,
            granted,
            models,
            info: {
              value: {
                status: "signedIn",
                providerName: "ChatGPT Rotate",
                providerType: "openai-compatible",
              },
            },
          },
        },
        {
          thing: denied,
          kind: "pi.providers.anthropic",
          granted: new Set<string>(),
          ref: {
            state,
            granted: new Set<string>(),
            models,
            info: {
              value: {
                status: "signedIn",
                providerName: "Anthropic",
                providerType: "anthropic",
              },
            },
          },
        },
      ];
      Reflect.apply(captureProviders, undefined, [held]);
      let acquired = 0;
      let released = 0;
      harness.holdModelCatalog = (definition, params) => {
        assert.deepEqual(definition, { name: "pi.providers.session-models" });
        assert.deepEqual(params, { workspace: "workspace", agents: "own" });
        acquired++;
        return {
          complete: { value: true },
          listed: { watch: () => ({ value: { rows }, stop() {} }) },
          release() {
            released++;
          },
        };
      };
      const agents = new Map<number, ModelReference>([
        [1, { provider: google, modelId: "main" }],
        [2, { provider: google, modelId: "second" }],
        [3, { provider: "google", modelId: "second" }],
      ]);
      const token = { reasoning: true };
      let loaded = new Map<string, typeof token>([[`${google}/main`, token]]);
      const catalog = { getModel: (id: string, model: string) => loaded.get(`${id}/${model}`) };
      const fetches: string[] = [];
      let refused = false;
      let attaching = false;
      let firstStatus: Run["status"] = "running";
      let secondary: Run["secondary"];
      let pendingPlacement: string | undefined;
      let secondStatus: Run["status"] = "answered";
      const chatModels = {
        model(id: string, model: string) {
          const key = `${id}/${model}`;
          fetches.push(key);
          if (attaching) {
            attaching = false;
            throw Object.assign(new Error("providers: the session's models are still loading"), {
              code: "pi.providers.loading",
            });
          }
          if (refused) {
            throw new Error("Transient provider outage");
          }
          loaded.set(key, token);
        },
      };
      workerState.chatModels = chatModels;
      const durable = {
        root: () => ({
          agent: () => {
            assert.ok(isRecord(registration) && isUnknownArray(registration["value"]));
            return { extensions: registration["value"] };
          },
        }),
        snapshot: (doc: { definition: { kind: string } }, id: number) => {
          if (doc.definition.kind === "agent") {
            return { model: agents.get(id) };
          }
          assert.equal(id, 1);
          return {
            children: { 2: { latestRunId: 12 }, 3: { latestRunId: 13 } },
            receipts: pendingPlacement === undefined ? {} : { 12: { model: pendingPlacement } },
            runs: {
              12: {
                runId: 12,
                conversationId: 2,
                status: firstStatus,
                secondary,
              },
              13: {
                runId: 13,
                conversationId: 3,
                status: secondStatus,
              },
            },
          };
        },
        commit(change: (tx: unknown) => Promise<unknown>) {
          return change({
            scanConversations: () => ({
              items: [{ id: 1 }, { id: 2, owner: 1 }, { id: 3, owner: 1 }],
            }),
            doc: (_doc: unknown, id: number) => ({ model: agents.get(id) }),
            configure: (id: number, next: { model: ModelReference }) => agents.set(id, next.model),
          });
        },
      };
      const open = () => ({
        closing: false,
        durable,
        models: catalog,
        objects: { here: { info: { value: { workspace: "workspace" } } } },
      });
      workerState.harness = open();
      const resolveChoice = (provider: string, modelId: string) =>
        resolveModel({ provider, modelId }, context, catalog);
      assert.deepEqual(await resolveChoice("google", "second:high"), {
        model: { provider: google, modelId: "second" },
        suffix: "high",
        target: token,
      });
      for (const spelling of [google, "gOoGlE gEmInI", "google-team"]) {
        assert.deepEqual((await resolveChoice(spelling, "second")).model, {
          provider: google,
          modelId: "second",
        });
      }
      assert.deepEqual((await resolveChoice("chatgpt-rotate", "literal:high")).model, {
        provider: rotate,
        modelId: "literal:high",
      });
      assert.deepEqual(fetches, [`${google}/second`, `${rotate}/literal:high`]);
      await assert.rejects(resolveChoice("anthropic", "second"), /not granted Use/u);
      await assert.rejects(resolveChoice("missing", "second"), /Unknown model provider/u);
      await assert.rejects(resolveChoice(google, "missing"), /is not offered/u);

      // Official workers expose the catalog to the tool, not on OpenHarness.
      workerState.chatModels = undefined;
      const { models: _models, ...official } = open();
      workerState.harness = official;
      assert.deepEqual((await resolveChoice("google", "main")).model, {
        provider: google,
        modelId: "main",
      });
      await assert.rejects(
        resolveChoice("chatgpt-rotate", "main"),
        /cannot load chat models on demand/u,
      );
      assert.equal(released, acquired);

      loaded = new Map([[`${google}/main`, token]]);
      workerState.harness = open();
      refused = true;
      workerState.chatModels = chatModels;
      const offered: unknown = Reflect.apply(part, undefined, [[]]);
      assert.ok(isRecord(offered) && typeof offered["ready"] === "function");
      const runReady = offered["ready"];
      const ready = async (): Promise<void> => {
        await Reflect.apply(runReady, undefined, [context]);
      };
      await ready();
      assert.equal(catalog.getModel(google, "second"), undefined);
      assert.equal(restoreErrors.length, 1);
      assert.ok(restoreErrors.every((message) => message.includes("Transient provider outage")));
      refused = false;
      await prepareModels(2, context, catalog);
      assert.deepEqual(catalog.getModel(google, "second"), token);
      assert.deepEqual(agents.get(3), { provider: "google", modelId: "second" });
      await prepareModels(3, context, undefined);
      assert.deepEqual(agents.get(3), { provider: google, modelId: "second" });
      assert.deepEqual(fetches.slice(2), [`${google}/second`, `${google}/second`]);

      await modelsTest.test("startup and inherited run wait for providers to attach", async () => {
        for (const hydrate of [ready, () => prepareModels(2, context, catalog)]) {
          workerState.harness = open();
          loaded.delete(`${google}/second`);
          const before = fetches.length;
          attaching = true;
          await hydrate();
          assert.deepEqual(fetches.slice(before), [`${google}/second`, `${google}/second`]);
          assert.deepEqual(catalog.getModel(google, "second"), token);
        }
      });

      await modelsTest.test(
        "restart loads the pending placement model before it is saved",
        async () => {
          firstStatus = "pending";
          pendingPlacement = `${rotate}/second`;
          workerState.harness = open();
          loaded.set(`${google}/second`, token);
          await ready();
          assert.deepEqual(catalog.getModel(rotate, "second"), token);
          assert.deepEqual(agents.get(2), { provider: google, modelId: "second" });
        },
      );

      await modelsTest.test("restart restores a stopping child with a kept message", async () => {
        firstStatus = "stopping";
        secondary = [{ submissionId: 14, key: "secondary:14", keep: true }];
        loaded = new Map([[`${google}/main`, token]]);
        workerState.harness = open();
        await ready();
        assert.deepEqual(catalog.getModel(google, "second"), token);
      });

      await modelsTest.test("a corrupt placement receipt cannot skip other models", async () => {
        firstStatus = "pending";
        secondary = undefined;
        pendingPlacement = "invalid-placement-model";
        secondStatus = "running";
        agents.set(3, { provider: rotate, modelId: "second" });
        loaded = new Map([[`${google}/main`, token]]);
        workerState.harness = open();
        let before = fetches.length;
        await ready();
        assert.deepEqual(fetches.slice(before), [`${google}/second`, `${rotate}/second`]);
        assert.deepEqual(catalog.getModel(google, "second"), token);
        assert.deepEqual(catalog.getModel(rotate, "second"), token);

        // Startup skips the already-loaded model while restoring the running child's model.
        pendingPlacement = undefined;
        loaded.delete(`${rotate}/second`);
        workerState.harness = open();
        before = fetches.length;
        await ready();
        assert.deepEqual(fetches.slice(before), [`${rotate}/second`]);
        assert.deepEqual(catalog.getModel(rotate, "second"), token);
      });

      await modelsTest.test(
        "B7a-17: offerTools.ready returns immediately when host omits sections on extensions",
        async () => {
          let agentReads = 0;
          const noSectionsHarness = {
            ...open(),
            durable: {
              ...durable,
              root: () => ({
                agent: () => {
                  agentReads++;
                  return {
                    extensions: [{ name: "fitchmultz.subagents", tools: [] }],
                  };
                },
              }),
            },
          };
          workerState.harness = noSectionsHarness;
          loaded.set(`${google}/second`, token);
          loaded.set(`${rotate}/second`, token);
          await ready();
          assert.equal(agentReads, 1);
        },
      );

      await modelsTest.test(
        "B7a-19: overlapping recover calls share one in-flight pass without duplicate scans or fetches",
        async () => {
          let scans = 0;
          const scanGate = Promise.withResolvers<undefined>();
          const dedupHarness = {
            ...open(),
            durable: {
              ...durable,
              commit: async (change: (tx: unknown) => Promise<unknown>) => {
                scans++;
                await scanGate.promise;
                return durable.commit(change);
              },
            },
          };
          loaded.delete(`${rotate}/second`);
          workerState.harness = dedupHarness;
          const before = fetches.length;
          const firstReady = ready();
          const secondReady = ready();
          scanGate.resolve(undefined);
          await Promise.all([firstReady, secondReady]);
          assert.equal(scans, 1);
          assert.deepEqual(fetches.slice(before), [`${rotate}/second`]);
        },
      );

      await modelsTest.test(
        "B7a-20: closing or replaced harness stops recover, restore, resolve, and prepare before provider hold or AgentDoc commit",
        async () => {
          // 1) Closing during missingModels prevents withListedProviders AND prevents open.durable.root()
          let holdsBefore = acquired;
          let rootCalls = 0;
          const closingDuringScan = {
            ...open(),
            durable: {
              ...durable,
              root: async () => {
                rootCalls++;
                throw new Error("root() must not be called after harness closed during recovery");
              },
              commit: async (change: (tx: unknown) => Promise<unknown>) => {
                const res = await durable.commit(change);
                closingDuringScan.closing = true;
                return res;
              },
            },
          };
          loaded.delete(`${rotate}/second`);
          workerState.harness = closingDuringScan;
          await ready();
          assert.equal(acquired, holdsBefore);
          assert.equal(rootCalls, 0);

          // 1b) Closing during root.agent() returns immediately without retrying stale sections
          let staleAgentReads = 0;
          const closingDuringAgent = {
            ...open(),
            durable: {
              ...durable,
              root: async () => ({
                agent: async () => {
                  staleAgentReads++;
                  closingDuringAgent.closing = true;
                  return {
                    extensions: [{ name: "fitchmultz.subagents", sections: [] }],
                  };
                },
              }),
            },
          };
          loaded.set(`${google}/second`, token);
          loaded.set(`${rotate}/second`, token);
          workerState.harness = closingDuringAgent;
          await ready();
          assert.equal(staleAgentReads, 1);

          // 2) Closing during loadModel prevents AgentDoc commit in restore
          let committedAgents = 0;
          const closingDuringLoad = {
            ...open(),
            durable: {
              ...durable,
              commit: async (change: (tx: unknown) => Promise<unknown>) =>
                change({
                  scanConversations: () => ({ items: [{ id: 1 }, { id: 3, owner: 1 }] }),
                  doc: (_doc: unknown, id: number) => ({ model: agents.get(id) }),
                  configure: () => {
                    committedAgents++;
                  },
                }),
            },
          };
          agents.set(3, { provider: "google", modelId: "second" });
          loaded.delete(`${google}/second`);
          workerState.harness = closingDuringLoad;
          const prevChatModels = workerState.chatModels;
          workerState.chatModels = {
            model: async (provider: string, model: string) => {
              chatModels.model(provider, model);
              closingDuringLoad.closing = true;
            },
          };
          try {
            await ready();
            assert.equal(committedAgents, 0);
          } finally {
            workerState.chatModels = prevChatModels;
          }

          // 3) Closing during prepare snapshot throws without holding providers
          holdsBefore = acquired;
          const closingDuringPrepare = {
            ...open(),
            durable: {
              ...durable,
              snapshot: (doc: { definition: { kind: string } }, id: number) => {
                closingDuringPrepare.closing = true;
                return durable.snapshot(doc, id);
              },
            },
          };
          loaded.delete(`${google}/second`);
          workerState.harness = closingDuringPrepare;
          await assert.rejects(
            prepareModels(2, context, catalog),
            /The Roam harness is not open\./u,
          );
          assert.equal(acquired, holdsBefore);

          // 4) Replacing harness during resolve throws
          const replacedDuringResolve = open();
          workerState.harness = replacedDuringResolve;
          const origHold = harness.holdModelCatalog;
          harness.holdModelCatalog = (definition, params) => {
            workerState.harness = open();
            return origHold(definition, params);
          };
          try {
            await assert.rejects(
              resolveChoice("google", "second"),
              /The Roam harness is not open\./u,
            );
          } finally {
            harness.holdModelCatalog = origHold;
          }
        },
      );
    },
  );
});
