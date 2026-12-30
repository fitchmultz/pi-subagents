import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { compilerInvocation } from "../../scripts/typescript.mjs";
import type { Run } from "../../src/durable/state.ts";
import type {
  DurableContext,
  InputNotice,
  ModelReference,
  SubagentsDurableOptions,
} from "../../src/durable/types.ts";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";

interface ElementNode {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
  readonly key: unknown;
}

function collectElements(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectElements(child, out);
    }
    return out;
  }
  if (isRecord(node) && "type" in node && isRecord(node.props)) {
    out.push({ type: node.type, props: node.props, key: node.key });
    if (node.props.render !== undefined) {
      collectElements(node.props.render, out);
    }
    const children: unknown =
      typeof node.type === "function"
        ? Reflect.apply(node.type, undefined, [node.props])
        : node.props.children;
    collectElements(children, out);
  }
  return out;
}

const VIRTUAL_PREFIX = "roam-test-stub:";

const stubModules: Record<string, string> = {
  "@earendil-works/pi-roam/v1": `
    import * as schema from "@earendil-works/pi-schema";
    import { posix } from "node:path";
    export const { arr, bool, int, lit, nul, obj, opt, str, union } = schema;
    export const keyed = (shape) => shape;
    export const method = (_input, output) => output;
    export const oneOf = (...values) => schema.oneOf(values);
    export function checkValue(shape, value) {
      const result = schema.compile(shape).validate(value);
      return result.ok ? undefined : (result.errors[0]?.message ?? "invalid");
    }
    export const forbidden = (message) => new Error(message);
    export const reportError = (message, error) => globalThis.__roamTestCapture.reportError(message, error);
    export const isChordError = (error, code) => error?.code === code;
    export const withTicks = (ref, ...ticks) => ref !== undefined && ticks.every((tick) => ref.granted.has(tick)) ? ref : undefined;
    export const Translations = { name: "translations" };
    export function described(value, _description) {
      return value;
    }
    export function plugin(name) {
      return {
        name,
        id(suffix) {
          return name + "." + suffix;
        },
        entry(kind) {
          return { kind: name + "." + kind };
        },
        registry(key, opts) {
          return { key, opts };
        },
        thing(kind, options) {
          return { name: name + "." + kind, ...options };
        },
        document(_name, options) {
          return options;
        },
        local(_name, options) {
          return options;
        },
        messages(catalogs) {
          return {
            message: (key, ...params) => ({ namespace: name, key, params }),
            translations: Object.entries(catalogs).map(([locale, messages]) => ({ locale, messages })),
          };
        },
      };
    }
    export function contribute(host, _id, init) {
      init({
        registry: () => ({ value: undefined }),
        ...host,
      });
    }
    export function defineFacet(fn) {
      return fn;
    }
    export const TypedPath = schema.str({ pattern: "^/" });
    export const resolvedPath = (folder, path) => posix.isAbsolute(folder) ? posix.resolve(folder, path) : undefined;
    export const until = async (source) => source.value;
    export const untilAborted = async () => undefined;
    export const formatNumber = (value) => String(value);
  `,
  "@earendil-works/pi-roam/v1/harness": `
    import * as schema from "@earendil-works/pi-schema";
    export const ConversationKey = schema.str({ minLength: 1 });
    export const LocationInput = schema.obj({
      machine: schema.str({ minLength: 1 }),
      folder: schema.str({ pattern: "^/" }),
    });
    export const MANAGE = "manage";
    export function switchSchemas(verbs) {
      const Tool = schema.oneOf([...verbs, MANAGE]);
      return { Tool, Disabled: schema.arr(Tool) };
    }
    export const switchOf = (tool) => tool.slice(tool.lastIndexOf("__") + 2);
    export const toolSwitches = (...args) => {
      globalThis.__roamTestCapture?.toolSwitches(...args);
      return {};
    };
    export function conversationKey(id) {
      return String(id);
    }
    export const conversationId = Number;
    export const inputAuthor = (entry) => entry?.data?.author;
    export function inputDraft(sender, content, attachments, entry) {
      return { sender, content, attachments, entry };
    }
  `,
  "@earendil-works/pi-roam/v1/server": `
    export const checkLocks = (...args) => globalThis.__roamTestCapture.checkLocks(...args);
    export const policySnapshot = () => undefined;
    export const thingServer = (host, kind, options) => host.captureServer(kind, options);
  `,
  "@earendil-works/pi-roam/v1/worker": `
    export const WorkerRuntime = { name: "worker-runtime" };
    export const defineExtension = (ext) => ext;
    export const defineTool = (tool) => tool;
    export const defineDoc = (def) => ({ definition: def });
    export const defineSignal = (def) => ({ ...def, key: (k) => ({ signal: def.name, key: k }) });
    export const defineTask = (def) => ({ definition: def });
    export const hook = (task, handlers) => ({ task, handlers });
    export const section = (key, render, options) => ({ key, render, options });
    export const configure = async (tx, id, change) => tx.configure?.(id, change);
    export const chord = (fn, context) => fn(context);
    export const hold = (...args) => globalThis.__roamTestCapture.hold(...args);
    export const LiveDoc = { definition: { kind: "live", initial: () => ({}) } };
    export const AgentDoc = { definition: { kind: "agent", initial: () => ({}) } };
    export const InboxDoc = { definition: { kind: "inbox", initial: () => ({ items: [] }) } };
    export const UsageDoc = { definition: { kind: "usage", initial: () => ({ models: {}, tools: {} }) } };
    export const AssistantEntry = { kind: "assistant" };
    export const ToolTask = { name: "tool" };
    export const SubmissionSettled = { name: "settled", version: 1, key: (k) => ({ signal: "settled", key: k }) };
  `,
  "@earendil-works/pi-roam/v1/worker/harness": `
    export const HarnessPlugins = { name: "harness-plugins" };
    export const SessionHarness = { name: "session-harness" };
    export const SessionSettings = { name: "session-settings" };
    export const thingHarness = (self, kind, part) => self.capturePart(kind, part);
    export const switchesTools = (self, kind, options) => self.captureManagement(kind, options);
    export const managedPart = (off) => off.includes("manage") ? { kindTools: "withheld" } : {};
    export const againWhen = () => () => () => undefined;
  `,
  "@earendil-works/pi-roam/v1/providers": `
    export const ModelProvider = { name: "pi.providers.model-provider" };
    export const SessionModels = { name: "pi.providers.session-models" };
  `,
  "@earendil-works/pi-roam/v1/worker/providers": `export {};`,
  "@earendil-works/elanor-markdown/core": `
    export const githubTags = [];
  `,
  "@earendil-works/elanor-markdown/react": `
    export const imageLinks = {};
    export function Markdown(props) {
      return { type: "Markdown", props };
    }
  `,
  "@earendil-works/elanor-react": `
    const element = (type) => (props) => ({ type, props });
    export const FileCard = Object.assign(element("FileCard"), {
      Root: element("FileCard.Root"),
      Title: element("FileCard.Title"),
      Icon: element("FileCard.Icon"),
      Description: element("FileCard.Description"),
      Actions: element("FileCard.Actions"),
    });
    export const Heading = () => null;
    export const IconButton = element("IconButton");
    export const Tooltip = {
      Root: element("Tooltip.Root"),
      Trigger: element("Tooltip.Trigger"),
      Portal: element("Tooltip.Portal"),
      Positioner: element("Tooltip.Positioner"),
      Popup: element("Tooltip.Popup"),
    };
    export const Message = {
      Text(props) {
        return { type: "Message.Text", props };
      },
    };
  `,
  "@earendil-works/pi-roam/v1/web": `
    export const CheckRow = () => null;
    export const ChevronRightIcon = (props) => ({ type: "svg", props });
    export const OpenInFullIcon = () => null;
    export const SmartToyIcon = () => null;
    export const useLinkHref = () => (path) => path;
    export const useMessages = () => ({ t: (key) => key });
    export const useRegistry = () => globalThis.__roamTestCapture.registryParts();
  `,
  "@earendil-works/pi-roam/v1/web/harness": `
    export const switchesPage = (self, kind, page) => self.capturePage(kind, page);
  `,
  "@earendil-works/pi-roam/v1/web/providers": `
    export const useSessionModels = () => ({ kind: "ready", rows: globalThis.__roamTestCapture.modelRows() });
  `,
  "@earendil-works/pi-roam/v1/web/sessions": `
    export const useFailureWords = () => undefined;
    export const useSessionAgent = () => globalThis.__roamTestCapture.sessionAgent();
  `,
  "@earendil-works/pi-roam/v1/web/subagents": `
    export const SubagentPane = Object.assign(() => null, { part: "subagent-pane" });
  `,
  "@earendil-works/pi-roam/v1/web/transcript": `
    export const SessionParts = { name: "session-parts" };
    export const useOpenConversation = () => (conversation) => globalThis.__roamTestCapture.openConversation(conversation);
    export const entryRenderer = () => undefined;
    export const toolCard = () => undefined;
  `,
  react: `
    export const useCallback = (fn) => fn;
    export const useState = (initial) => globalThis.__roamTestCapture.useState(initial);
  `,
  "react/jsx-runtime": `
    export function jsx(type, props, key) {
      return { type, props, key };
    }
    export const jsxs = jsx;
    export const Fragment = "Fragment";
  `,
};

nodeTest(
  "Roam facets register independent tool switches and carry child usage into transcript cards",
  async (t) => {
    const outDir = mkdtempSync(join(tmpdir(), "roam-card-test-"));
    t.after(() => rmSync(outDir, { recursive: true, force: true }));

    const repoRoot = resolve(import.meta.dirname, "../..");
    const compiler = compilerInvocation();
    const compiled = spawnSync(
      compiler.command,
      [
        ...compiler.args,
        "--ignoreConfig",
        "--noCheck",
        "--jsx",
        "react-jsx",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        "--target",
        "esnext",
        "--rewriteRelativeImportExtensions",
        "--rootDir",
        repoRoot,
        "--outDir",
        outDir,
        join(repoRoot, "roam/web.tsx"),
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.equal(
      compiled.status,
      0,
      compiled.stderr.length > 0 ? compiled.stderr : compiled.stdout,
    );

    let capturedOptions: SubagentsDurableOptions | undefined;
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (Object.hasOwn(stubModules, specifier)) {
          return { shortCircuit: true, url: `${VIRTUAL_PREFIX}${specifier}` };
        }
        if (specifier.endsWith(".module.css")) {
          return { shortCircuit: true, url: `${VIRTUAL_PREFIX}css` };
        }
        if (
          specifier === "../src/durable/core.ts" &&
          context.parentURL?.endsWith("/roam/worker.ts") === true
        ) {
          return { shortCircuit: true, url: `${VIRTUAL_PREFIX}durable-core` };
        }
        if (context.parentURL?.startsWith(VIRTUAL_PREFIX) === true) {
          return nextResolve(specifier, { ...context, parentURL: import.meta.url });
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === `${VIRTUAL_PREFIX}css`) {
          return {
            shortCircuit: true,
            format: "module",
            source: `export default new Proxy({}, { get: (_t, prop) => String(prop) });`,
          };
        }
        if (url === `${VIRTUAL_PREFIX}durable-core`) {
          return {
            shortCircuit: true,
            format: "module",
            source: `
              import { createSubagentsDurableExtensionWithPrimitives as create } from ${JSON.stringify(new URL("../../src/durable/core.ts", import.meta.url).href)};
              export function createSubagentsDurableExtensionWithPrimitives(p, schema, options) {
                globalThis.__roamTestCapture?.options(options);
                return create(p, schema, options);
              }
            `,
          };
        }
        if (url.startsWith(VIRTUAL_PREFIX)) {
          const key = url.slice(VIRTUAL_PREFIX.length);
          const source = stubModules[key];
          if (source !== undefined) {
            return { shortCircuit: true, format: "module", source };
          }
        }
        return nextLoad(url, context);
      },
    });
    const prevCapture: unknown = Reflect.get(globalThis, "__roamTestCapture");
    let switchDeclaration: unknown;
    let holdModelCatalog: (...args: unknown[]) => unknown = () =>
      assert.fail("Unexpected model catalog hold");
    let modelRows: () => readonly unknown[] = () => [];
    let sessionAgent: () => unknown = () => ({ kind: "unavailable" });
    let registryParts: () => readonly unknown[] = () => [];
    const openedConversations: string[] = [];
    let stateValues: unknown[] = [];
    let stateCursor = 0;
    const renderStateful = (render: () => unknown) => {
      stateCursor = 0;
      return collectElements(render());
    };
    const resetState = () => {
      stateValues = [];
      stateCursor = 0;
    };
    const restoreErrors: string[] = [];
    const lockDiffs: unknown[] = [];
    const capture = {
      options: (options: SubagentsDurableOptions) => {
        capturedOptions = options;
      },
      toolSwitches: (...args: unknown[]) => {
        switchDeclaration = args;
      },
      hold: (...args: unknown[]) => holdModelCatalog(...args),
      modelRows: () => modelRows(),
      sessionAgent: () => sessionAgent(),
      registryParts: () => registryParts(),
      openConversation: (conversation: string) => {
        openedConversations.push(conversation);
      },
      useState: (initial: unknown) => {
        const slot = stateCursor++;
        if (slot >= stateValues.length) {
          stateValues[slot] =
            typeof initial === "function" ? Reflect.apply(initial, undefined, []) : initial;
        }
        const setState = (next: unknown) => {
          stateValues[slot] =
            typeof next === "function" ? Reflect.apply(next, undefined, [stateValues[slot]]) : next;
        };
        return [stateValues[slot], setState] as const;
      },
      checkLocks(_policy: unknown, _kind: unknown, _thing: unknown, diffs: unknown) {
        lockDiffs.push(diffs);
      },
      reportError(message: string, error: unknown) {
        restoreErrors.push(`${message}: ${String(error)}`);
      },
    };
    Reflect.set(globalThis, "__roamTestCapture", capture);
    t.after(() => {
      hooks.deregister();
      if (prevCapture === undefined) {
        Reflect.deleteProperty(globalThis, "__roamTestCapture");
      } else {
        Reflect.set(globalThis, "__roamTestCapture", prevCapture);
      }
    });

    const workerMod: unknown = await import("../../roam/worker.ts");
    const cardWordsMod: unknown = await import(
      pathToFileURL(join(outDir, "roam/card-words.js")).href
    );
    const cardMod: unknown = await import(pathToFileURL(join(outDir, "roam/card.js")).href);
    const webMod: unknown = await import(pathToFileURL(join(outDir, "roam/web.js")).href);
    assert.ok(
      isRecord(workerMod) && isRecord(cardWordsMod) && isRecord(cardMod) && isRecord(webMod),
    );

    const facet = workerMod.default;
    assert.ok(typeof facet === "function");
    let part: unknown;
    let providersPart: unknown;
    let registration: unknown;
    let management: unknown;
    const workerState: {
      harness?: unknown;
      settings?: unknown;
      adapters?: unknown;
      chatModels?: unknown;
    } = {};
    Reflect.apply(facet, undefined, [
      {
        registry(registry: { name: string }) {
          return {
            get value() {
              if (registry.name === "session-harness") {
                return workerState.harness;
              }
              return {
                host: {
                  usableRegistry: (definition: { name?: string; key?: string }) => {
                    if (definition.name === "session-settings") {
                      return { value: workerState.settings };
                    }
                    if (definition.name === "pi.providers.chat-models") {
                      return { value: workerState.chatModels };
                    }
                    return {
                      value: definition.key === "host-adapters" ? workerState.adapters : undefined,
                    };
                  },
                },
              };
            },
          };
        },
        capturePart(kind: { name: string }, apply: unknown) {
          if (kind.name === "pi.providers.model-provider") {
            providersPart = apply;
          } else {
            part = apply;
          }
        },
        captureManagement(_kind: unknown, options: unknown) {
          management = options;
        },
        writable(value: unknown) {
          return {
            value,
            set(next: unknown) {
              this.value = next;
            },
          };
        },
        contribute(_registry: unknown, contribution: unknown) {
          registration = contribution;
        },
      },
    ]);
    assert.ok(capturedOptions?.inputDraft !== undefined);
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
        await assert.rejects(
          prepare("~\\work"),
          /working machine did not resolve its home folder/u,
        );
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
        const { resolveModel, prepareModels } = capturedOptions ?? {};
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
        holdModelCatalog = (definition, params) => {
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
              assert.ok(isRecord(registration) && isUnknownArray(registration.value));
              return { extensions: registration.value };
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
              configure: (id: number, next: { model: ModelReference }) =>
                agents.set(id, next.model),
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
        assert.ok(isRecord(offered) && typeof offered.ready === "function");
        const runReady = offered.ready;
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

        await modelsTest.test(
          "startup and inherited run wait for providers to attach",
          async () => {
            for (const hydrate of [ready, () => prepareModels(2, context, catalog)]) {
              workerState.harness = open();
              loaded.delete(`${google}/second`);
              const before = fetches.length;
              attaching = true;
              await hydrate();
              assert.deepEqual(fetches.slice(before), [`${google}/second`, `${google}/second`]);
              assert.deepEqual(catalog.getModel(google, "second"), token);
            }
          },
        );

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
            const origHold = holdModelCatalog;
            holdModelCatalog = (definition, params) => {
              workerState.harness = open();
              return origHold(definition, params);
            };
            try {
              await assert.rejects(
                resolveChoice("google", "second"),
                /The Roam harness is not open\./u,
              );
            } finally {
              holdModelCatalog = origHold;
            }
          },
        );
      },
    );

    await t.test(
      "nearest switches filter only the selected tools and leave lifecycle installed",
      async () => {
        const configurePart = part;
        assert.ok(typeof configurePart === "function");
        const extension = () => {
          assert.ok(isRecord(registration) && isUnknownArray(registration.value));
          const installed = registration.value[0];
          assert.ok(isRecord(installed));
          assert.equal(installed.name, "fitchmultz.subagents");
          return installed;
        };
        const lifecycle = extension();
        assert.ok(isRecord(management));
        assert.equal(management.scope, "main");
        assert.deepEqual(lifecycle.tools, []);
        assert.equal(Object.hasOwn(lifecycle, "namespace"), false);
        assert.ok(isUnknownArray(lifecycle.hooks) && lifecycle.hooks.length > 0);
        const tasks: unknown = lifecycle.tasks;
        assert.ok(isUnknownArray(tasks));
        assert.deepEqual(
          tasks.map((task) => {
            assert.ok(isRecord(task) && isRecord(task.definition));
            return task.definition.name;
          }),
          ["fitchmultz.subagents.anchor", "fitchmultz.subagents.reporter"],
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
          assert.equal(result.tools, undefined, "the settings kind must not own the direct tools");
          const installed = extension();
          assert.equal(installed.hooks, lifecycle.hooks);
          assert.equal(installed.tasks, lifecycle.tasks);
          const offered = installed.tools;
          assert.ok(isUnknownArray(offered));
          const tools = offered.map((tool) => {
            assert.ok(isRecord(tool));
            return tool;
          });
          return { tools, kindTools: result.kindTools };
        };
        const global = hold("global", []);
        const project = hold("project", []);
        assert.deepEqual(
          selected(global).tools.map((tool) => tool.name),
          names,
        );
        const namespace = extension().namespace;
        assert.ok(isRecord(namespace));
        assert.equal(management.description, namespace.description);
        for (const [index, key] of ["delegate", "agent_runs", "intercom"].entries()) {
          project.ref.disabled.value = [key];
          assert.deepEqual(
            selected(global, project).tools.map((tool) => tool.name),
            names.filter((_, i) => i !== index),
          );
        }
        project.ref.disabled.value = ["manage"];
        const visible = selected(global, project);
        assert.deepEqual(
          visible.tools.map((tool) => tool.name),
          names,
        );
        assert.equal(visible.kindTools, "withheld");
        const intercom = visible.tools.find((tool) => tool.name === names[2]);
        assert.ok(typeof intercom?.execute === "function");
        project.ref.disabled.value.push("intercom");
        await assert.rejects(
          Promise.resolve(Reflect.apply(intercom.execute, undefined, [{}, {}, {}])),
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
      assert.ok(typeof webMod.default === "function");
      Reflect.apply(webMod.default, undefined, [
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
      assert.equal(pageKind.name, "fitchmultz.subagents.tools");
      assert.deepEqual(switchDeclaration, [["delegate", "agent_runs", "intercom"], "Pi Subagents"]);
      assert.deepEqual(switchesPage.switches, ["delegate", "agent_runs", "intercom"]);
      assert.ok(isRecord(switchesPage.labels));
      assert.deepEqual(Object.keys(switchesPage.labels), ["delegate", "agent_runs", "intercom"]);
      const note = switchesPage.note;
      assert.ok(isRecord(note) && typeof note.key === "string");
      const noteKey = note.key;
      assert.ok(isUnknownArray(translations));
      const entries = translations.map((entry) => {
        assert.ok(isRecord(entry) && isRecord(entry.messages) && typeof entry.locale === "string");
        return [entry.locale, entry.messages] as const;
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
      assert.ok(isRecord(server) && typeof server.default === "function");
      let definitions: unknown;
      let serveStore: unknown;
      Reflect.apply(server.default, undefined, [
        {
          serve(_store: unknown, setup: unknown) {
            serveStore = setup;
          },
          captureServer(_kind: unknown, options: unknown) {
            definitions = options;
          },
        },
      ]);
      assert.ok(isRecord(definitions) && typeof definitions.implement === "function");
      const policy = definitions.policy;
      assert.ok(
        isRecord(policy) && isRecord(policy.value) && typeof policy.value.read === "function",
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
      const members: unknown = Reflect.apply(definitions.implement, undefined, [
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
      assert.ok(isRecord(members) && typeof members.disabled === "function");
      const disabled = ["delegate", "intercom", "manage"];
      assert.deepEqual(Reflect.apply(members.disabled, undefined, []), { value: disabled });
      assert.deepEqual(
        await Reflect.apply(policy.value.read, undefined, [thing, { get: async () => store }]),
        { disabled },
      );
      assert.ok(typeof members.switchTool === "function");
      assert.deepEqual(
        await Reflect.apply(members.switchTool, undefined, [{ tool: "intercom", on: false }, {}]),
        disabled,
      );
      assert.deepEqual(lockDiffs, [[{ field: "disabled", from: disabled, to: disabled }]]);
    });

    const inputDraft = capturedOptions.inputDraft;
    const reportWithUsage: InputNotice = {
      kind: "report",
      conversation: "conv-123",
      label: "Researcher",
      outcome: "answered",
      text: "Subagent Researcher (runId 1) answered [$1.25, 150.0K tokens]: Done",
      body: "**Done**",
      usage: "$1.25, 150.0K tokens",
      model: "vendor/child",
      cwd: "/work",
      changedFiles: ["parser.ts"],
    };
    const draftWithUsage = inputDraft(reportWithUsage);
    assert.ok(draftWithUsage.entry !== undefined);
    assert.equal(draftWithUsage.entry.kind, "fitchmultz.subagents.report");
    assert.deepEqual(draftWithUsage.entry.data, {
      label: "Researcher",
      body: "**Done**",
      outcome: "answered",
      usage: "$1.25, 150.0K tokens",
      model: "vendor/child",
      cwd: "/work",
      changedFiles: ["parser.ts"],
    });

    const ReportEntryView = cardMod.ReportEntryView;
    if (typeof ReportEntryView !== "function") {
      throw new Error("Expected ReportEntryView function export");
    }
    const renderReport = (props: Record<string, unknown>) =>
      renderStateful(() => Reflect.apply(ReportEntryView, undefined, [props]));
    await t.test(
      "report cards render compact single-line rows that expand inline and resolve Run details model",
      () => {
        resetState();
        registryParts = () => [{ slot: "side", part: "subagent-pane" }];
        modelRows = () => [
          {
            provider: "vendor",
            models: [{ model: "child", name: "Display Child Model" }],
          },
        ];
        try {
          const reportProps = {
            entry: { data: draftWithUsage.entry?.data },
            committed: {
              data: { author: { kind: "subagent", conversation: "conv-123", name: "Researcher" } },
            },
          };
          // Collapsed by default: single-line row with badge, name, resolved model, usage, chevron, and OpenChild.
          const collapsed = renderReport(reportProps);
          const usage = collapsed.find((el) => el.props.title === "$1.25, 150.0K tokens");
          assert.equal(usage?.props.children, "$1.25 · 150.0K");
          assert.ok(collapsed.some((el) => el.props.children === "Researcher"));
          assert.ok(collapsed.some((el) => el.props.children === "done"));
          assert.ok(
            collapsed.some(
              (el) =>
                el.props.title === "vendor/child" && el.props.children === "Display Child Model",
            ),
          );
          const toggle = collapsed.find(
            (el) => el.type === "button" && el.props.className === "reportToggle",
          );
          assert.equal(toggle?.props["aria-expanded"], false);
          assert.equal(
            collapsed.some((el) => el.type === "Markdown" || el.type === "details"),
            false,
            "collapsed report card omits full markdown report and run details",
          );

          // Clicking OpenChild opens the child pane directly without toggling expansion.
          const openButton = collapsed.find(
            (el) =>
              el.type === "IconButton" && el.props["data-subagent-card-open"] === "Researcher",
          );
          assert.ok(openButton !== undefined && typeof openButton.props.onClick === "function");
          Reflect.apply(openButton.props.onClick, undefined, []);
          assert.deepEqual(openedConversations, ["conv-123"]);
          assert.equal(
            renderReport(reportProps).find((el) => el.props.className === "reportToggle")?.props[
              "aria-expanded"
            ],
            false,
          );

          // Clicking the compact row expands inline to show full markdown and Run details with resolved model name.
          assert.ok(typeof toggle.props.onClick === "function");
          Reflect.apply(toggle.props.onClick, undefined, []);
          const expanded = renderReport(reportProps);
          const expandedToggle = expanded.find((el) => el.props.className === "reportToggle");
          assert.equal(expandedToggle?.props["aria-expanded"], true);
          assert.equal(
            expanded.some((el) => el.type === "Message.Text"),
            false,
            "expanded report renders full markdown without double-disclosure clamp",
          );
          assert.ok(
            expanded.some((el) => el.type === "Markdown" && el.props.text === reportWithUsage.body),
          );
          assert.ok(expanded.some((el) => el.type === "details"));
          const summary = expanded.find((el) => el.type === "summary");
          assert.ok(
            isUnknownArray(summary?.props.children) &&
              summary.props.children.includes("runDetails"),
          );
          // Run details resolves model via ModelName (human name, never raw provider UUID in <code>).
          assert.deepEqual(
            expanded.filter((el) => el.type === "code").map((el) => el.props.children),
            ["/work", "parser.ts"],
          );
          const resolvedModels = expanded.filter(
            (el) =>
              el.props.title === "vendor/child" && el.props.children === "Display Child Model",
          );
          assert.equal(
            resolvedModels.length,
            2,
            "header and Run details both resolve model name via ModelName",
          );

          // Clicking again collapses back to a single line.
          assert.ok(typeof expandedToggle.props.onClick === "function");
          Reflect.apply(expandedToggle.props.onClick, undefined, []);
          assert.equal(
            renderReport(reportProps).some((el) => el.type === "Markdown"),
            false,
          );
        } finally {
          modelRows = () => [];
          registryParts = () => [];
          openedConversations.length = 0;
        }
      },
    );

    await t.test("report cards reuse the shared provider model index", () => {
      let indexed = 0;
      const models = [
        {
          model: "child",
          get name() {
            indexed++;
            return "Display name";
          },
        },
      ];
      modelRows = () => [{ provider: "vendor", models }];
      try {
        for (let index = 0; index < 2; index++) {
          resetState();
          const card = renderReport({ entry: { data: draftWithUsage.entry?.data } });
          assert.ok(
            card.some(
              (element) =>
                element.props.title === "vendor/child" && element.props.children === "Display name",
            ),
          );
        }
        assert.equal(indexed, 1);
      } finally {
        modelRows = () => [];
      }
    });

    const reportWithoutUsage: InputNotice = {
      kind: "report",
      conversation: "conv-123",
      label: "Researcher",
      outcome: "answered",
      text: "Subagent Researcher (runId 2) answered: Plain",
      body: "Plain",
    };
    const draftWithoutUsage = inputDraft(reportWithoutUsage);
    assert.ok(draftWithoutUsage.entry !== undefined);
    assert.deepEqual(draftWithoutUsage.entry.data, {
      label: "Researcher",
      body: "Plain",
      outcome: "answered",
    });
    resetState();
    const renderedWithout = renderReport({ entry: { data: draftWithoutUsage.entry.data } });
    assert.ok(
      !renderedWithout.some((el) => el.props.className === "usage" || el.type === "details"),
    );

    // Stopped report with empty body and no lineage renders a non-expandable single-line summary.
    resetState();
    const emptyStopped = renderReport({
      entry: { data: { label: "Idle", body: "", outcome: "stopped" } },
    });
    assert.equal(
      emptyStopped.some((el) => el.props.className === "reportToggle"),
      false,
    );
    assert.ok(emptyStopped.some((el) => el.props.className === "reportSummary"));

    // Failed report defaults to expanded so errors are immediately visible and collapses on click.
    const failure = "Provider rejected this request: account not signed in.";
    const failedProps = {
      entry: {
        data: {
          outcome: "failed",
          body: "",
          failure: { reason: "provider_error", detail: failure },
        },
      },
      committed: {
        data: { author: { kind: "subagent", conversation: "123", name: "Legacy name" } },
      },
    };
    resetState();
    const failedExpanded = renderReport(failedProps);
    assert.ok(failedExpanded.some((el) => el.props.children === "Legacy name"));
    assert.ok(failedExpanded.some((el) => el.props.children === "failedBadge"));
    assert.ok(
      failedExpanded.some((el) => el.props.children === failure),
      "failed report defaults to expanded so error detail is visible immediately",
    );
    const failedToggle = failedExpanded.find((el) => el.props.className === "reportToggle");
    assert.ok(failedToggle !== undefined && typeof failedToggle.props.onClick === "function");
    assert.equal(failedToggle.props["aria-expanded"], true);
    Reflect.apply(failedToggle.props.onClick, undefined, []);
    const failedCollapsed = renderReport(failedProps);
    assert.equal(
      failedCollapsed.some((el) => el.props.children === failure),
      false,
    );

    await t.test("delegation renders the same row throughout its lifecycle", () => {
      const delegateCard = cardMod.delegateCard;
      assert.ok(isRecord(delegateCard) && typeof delegateCard.item === "function");
      assert.equal(delegateCard.itemAllStatuses, true);
      for (const [status, badge] of [
        ["pending", "pending"],
        ["running", "running"],
        ["error", "failedBadge"],
        ["done", "delegated"],
        ["cancelled", "cancelled"],
      ] as const) {
        const card = collectElements(
          Reflect.apply(delegateCard.item, undefined, [
            {
              call: {
                name: "fitchmultz__subagents__tools__delegate",
                status,
                args: { kind: "object", value: { name: "Researcher" } },
                ...(status === "error" ? { error: failure } : {}),
              },
            },
          ]),
        );
        assert.ok(
          card.some(
            (el) =>
              el.props["data-subagent-card"] === "Researcher" &&
              el.props["data-delegation-status"] === status,
          ),
        );
        assert.ok(card.some((el) => el.props.children === badge));
        if (status === "error") {
          assert.ok(card.some((el) => el.props.children === failure));
        }
      }
    });

    await t.test("Intercom card claims use message only when workingOn is absent", () => {
      const card = cardMod.intercomCard;
      assert.ok(isRecord(card) && typeof card.running === "function");
      for (const [value, key] of [
        [{ message: "Reviewing parser" }, "update"],
        [{ workingOn: "", message: "Reviewing parser" }, "clear"],
        [{ workingOn: " \t " }, "clear"],
      ] as const) {
        assert.deepEqual(
          Reflect.apply(card.running, undefined, [
            {
              name: "fitchmultz__subagents__tools__intercom",
              status: "running",
              args: { kind: "object", value: { action: "claim", ...value } },
            },
          ]),
          { kind: "agent", verb: { namespace: "fitchmultz.subagents", key, params: [true] } },
        );
      }
    });

    await t.test("nested Intercom sends distinguish a stopped call from failed delivery", () => {
      const card = cardMod.intercomCard;
      assert.ok(
        isRecord(card) &&
          typeof card.describe === "function" &&
          typeof card.description === "function",
      );
      const send = {
        name: "fitchmultz__subagents__tools__intercom",
        args: { kind: "object", value: { action: "send", to: "Editor", message: "Review" } },
        toolCall: "send-1",
        depth: 1,
      };
      for (const [status, key] of [
        ["failed", "failedMessage"],
        ["uncertain", "uncertainMessage"],
      ] as const) {
        const call = { ...send, status: "done", error: JSON.stringify({ status }) };
        assert.deepEqual(Reflect.apply(card.describe, undefined, [call]), {
          kind: "agent",
          verb: { namespace: "fitchmultz.subagents", key, params: ["Editor"] },
          object: "Editor",
        });
      }
      const cancelled = { ...send, status: "cancelled", error: '{"status":"uncertain"}' };
      assert.deepEqual(Reflect.apply(card.description, undefined, [cancelled]), {
        namespace: "fitchmultz.subagents",
        key: "stopped",
        params: [],
      });
    });

    await t.test("card details retain bracketed errors without showing incomplete answers", () => {
      const card = cardMod.runsCard;
      assert.ok(isRecord(card) && typeof card.detail === "function");
      const inspect = {
        name: "fitchmultz__subagents__tools__agent_runs",
        args: { kind: "object", value: { action: "inspect", runId: 1 } },
        diagnostics: [],
        toolCall: "inspect-1",
      };
      const cutReceipt = '{"accepted":false,"reason":"off';
      for (const [fields, line] of [
        [
          {
            status: "error",
            error: cutReceipt,
            diagnostics: [{ severity: "error", message: "Provider is offline" }],
          },
          "Provider is offline",
        ],
        [{ status: "error", error: cutReceipt }, "callFailed"],
        [
          {
            status: "error",
            error: "[provider_error] denied",
            output: '{"text":"Access expired"}',
          },
          "Access expired",
        ],
        [{ status: "error", error: " [provider_error] denied \n" }, "[provider_error] denied"],
        [
          {
            status: "cancelled",
            diagnostics: [{ severity: "error", message: " {worker} stopped \n" }],
          },
          "{worker} stopped",
        ],
      ] as const) {
        const detail: unknown = Reflect.apply(card.detail, undefined, [
          { call: { ...inspect, ...fields } },
        ]);
        assert.ok(
          collectElements(detail).some((el) => el.props.children === line),
          line,
        );
      }
      assert.equal(
        Reflect.apply(card.detail, undefined, [
          { call: { ...inspect, status: "done", output: '{"text":"unfinished answer' } },
        ]),
        null,
      );
    });

    const runsCard = cardMod.runsCard;
    assert.ok(
      isRecord(runsCard) &&
        typeof runsCard.describe === "function" &&
        typeof runsCard.description === "function" &&
        typeof runsCard.detail === "function",
    );
    for (const [action, verb, description] of [
      ["list", "list", "runs"],
      ["unhandled", "listUnhandled", "unhandled"],
    ] as const) {
      const call = {
        name: "fitchmultz__subagents__tools__agent_runs",
        status: "done",
        args: { kind: "object", value: { action } },
        subject: { action, total: 1 },
        output: '{"runs":[{"runId":1,"name":"Editor","status":"answered"}],"offset":0,"total":1}',
      };
      assert.deepEqual(Reflect.apply(runsCard.describe, undefined, [call]), {
        kind: "agent",
        verb: { namespace: "fitchmultz.subagents", key: verb, params: [false] },
      });
      assert.deepEqual(Reflect.apply(runsCard.description, undefined, [call]), {
        namespace: "fitchmultz.subagents",
        key: description,
        params: [1],
      });
      assert.equal(Reflect.apply(runsCard.detail, undefined, [{ call }]), null);
    }
    const directBatch = {
      name: "fitchmultz__subagents__tools__agent_runs",
      status: "done",
      args: { kind: "object", value: { action: "handled", ids: ["2", "1", "2"] } },
    };
    const retainedBatch = {
      ...directBatch,
      args: { kind: "cut", text: '{"action":"handled","ids":[' },
      subject: { action: "handled", status: "handled", count: 2 },
    };
    const steered = {
      name: retainedBatch.name,
      status: "done",
      args: {
        kind: "object",
        value: { action: "continue", runId: 1, prompt: "Focus on the parser." },
      },
      subject: { action: "continue", status: "steered", label: "Editor" },
    };
    assert.deepEqual(Reflect.apply(runsCard.describe, undefined, [steered]), {
      kind: "agent",
      verb: { namespace: "fitchmultz.subagents", key: "steer", params: ["Editor", false] },
      object: "Editor",
    });
    for (const call of [directBatch, retainedBatch]) {
      assert.deepEqual(Reflect.apply(runsCard.describe, undefined, [call]), {
        kind: "agent",
        verb: { namespace: "fitchmultz.subagents", key: "handledRuns", params: [2, false] },
      });
      assert.equal(Reflect.apply(runsCard.description, undefined, [call]), "");
    }

    await t.test(
      "B7a-18: linear JSON prefix scanner skips leading containers/null and stops on incomplete tokens",
      () => {
        const presentationFn = cardWordsMod.presentation;
        assert.ok(typeof presentationFn === "function");
        const sendWithAttachments: unknown = Reflect.apply(presentationFn, undefined, [
          {
            name: "fitchmultz__subagents__tools__intercom",
            status: "running",
            args: {
              kind: "cut",
              text: '{"attachments":[{"type":"snippet","name":"a","content":"{fake:\\"stop\\"}"}],"action":"send","to":"Editor","message":"trun',
            },
          },
        ]);
        assert.ok(isRecord(sendWithAttachments));
        assert.equal(sendWithAttachments.action, "send");
        assert.equal(sendWithAttachments.label, "Editor");

        const handledWithIds: unknown = Reflect.apply(presentationFn, undefined, [
          {
            name: "fitchmultz__subagents__tools__agent_runs",
            status: "running",
            args: { kind: "cut", text: '{"ids":["1","2"],"action":"handled"}' },
          },
        ]);
        assert.ok(isRecord(handledWithIds));
        assert.equal(handledWithIds.action, "handled");

        const continueWithNull: unknown = Reflect.apply(presentationFn, undefined, [
          {
            name: "fitchmultz__subagents__tools__agent_runs",
            status: "running",
            args: {
              kind: "cut",
              text: '{"model":null,"action":"continue","readOnly":true,"prompt":"next',
            },
          },
        ]);
        assert.ok(isRecord(continueWithNull));
        assert.equal(continueWithNull.action, "continue");
        assert.equal(continueWithNull.readOnly, true);

        const incompleteContainer: unknown = Reflect.apply(presentationFn, undefined, [
          {
            name: "fitchmultz__subagents__tools__intercom",
            status: "running",
            args: { kind: "cut", text: '{"attachments":[{"content":"\\"action\\":\\"send\\"' },
          },
        ]);
        assert.ok(isRecord(incompleteContainer));
        assert.equal(incompleteContainer.action, "");
      },
    );

    await t.test(
      "B7a-21: control-only claims render as clearing in card-words and card input",
      () => {
        const card = cardMod.intercomCard;
        assert.ok(
          isRecord(card) && typeof card.running === "function" && typeof card.input === "function",
        );
        for (const args of [
          { kind: "object", value: { action: "claim", workingOn: "\u0000\u0007\u001b" } },
          { kind: "object", value: { action: "claim", message: "\u0085 \t" } },
          { kind: "cut", text: '{"action":"claim","workingOn":"\\u0000\\t "' },
        ]) {
          assert.deepEqual(
            Reflect.apply(card.running, undefined, [
              { name: "fitchmultz__subagents__tools__intercom", status: "running", args },
            ]),
            {
              kind: "agent",
              verb: { namespace: "fitchmultz.subagents", key: "clear", params: [true] },
            },
          );
        }
        // Cut args without workingOn must not assume clearing
        assert.deepEqual(
          Reflect.apply(card.running, undefined, [
            {
              name: "fitchmultz__subagents__tools__intercom",
              status: "running",
              args: { kind: "cut", text: '{"action":"claim","message":"Review' },
            },
          ]),
          {
            kind: "agent",
            verb: { namespace: "fitchmultz.subagents", key: "update", params: [true] },
          },
        );
        // card.tsx intercomCard.input returns null for control-only claims
        assert.equal(
          Reflect.apply(card.input, undefined, [
            { args: { kind: "object", value: { action: "claim", workingOn: "\u0000\u001b " } } },
          ]),
          null,
        );
        assert.deepEqual(
          Reflect.apply(card.input, undefined, [
            { args: { kind: "object", value: { action: "claim", workingOn: "  ship\nfix " } } },
          ]),
          { code: "ship fix" },
        );
      },
    );

    await t.test(
      "B7a-22 & B7a-24: refusalReason stays strict while failureText extracts reason/error/guidance and Detail renders last/inspect answers",
      () => {
        const refusalReasonFn = cardWordsMod.refusalReason;
        assert.ok(typeof refusalReasonFn === "function");
        const intercom = cardMod.intercomCard;
        assert.ok(isRecord(intercom) && typeof intercom.detail === "function");

        // refusalReason strictly checks reason only (ignores error and guidance)
        const errorOnlyCall = {
          name: "fitchmultz__subagents__tools__intercom",
          status: "error",
          args: { kind: "object", value: { action: "last", to: "away" } },
          details: { action: "last", status: "failed" },
          output: JSON.stringify({ error: "Peer offline" }),
          diagnostics: [],
          toolCall: "last-err-1",
        };
        assert.equal(Reflect.apply(refusalReasonFn, undefined, [errorOnlyCall]), undefined);

        // Detail failureText extracts error from parsed output
        const errDetail: unknown = Reflect.apply(intercom.detail, undefined, [
          { call: errorOnlyCall },
        ]);
        assert.ok(collectElements(errDetail).some((el) => el.props.children === "Peer offline"));

        // Guidance fallback when reason and error are absent/blank
        const guidanceCall = {
          name: "fitchmultz__subagents__tools__intercom",
          status: "error",
          args: { kind: "object", value: { action: "send", to: "away", message: "hi" } },
          details: { action: "send", status: "failed", reason: "  ", guidance: "Check recipient" },
          output: JSON.stringify({ ok: false }),
          diagnostics: [],
          toolCall: "send-err-2",
        };
        assert.equal(Reflect.apply(refusalReasonFn, undefined, [guidanceCall]), undefined);
        const guidanceDetail: unknown = Reflect.apply(intercom.detail, undefined, [
          { call: guidanceCall },
        ]);
        assert.ok(
          collectElements(guidanceDetail).some((el) => el.props.children === "Check recipient"),
        );

        // Incomplete JSON error still rejected
        const cutErrCall = {
          ...errorOnlyCall,
          output: '{"error":"trun',
          error: '{"guidance":"cut',
        };
        const cutDetail: unknown = Reflect.apply(intercom.detail, undefined, [
          { call: cutErrCall },
        ]);
        assert.ok(collectElements(cutDetail).some((el) => el.props.children === "callFailed"));

        // B7a-24: Detail renders done last answer + truncation cue using single presentation()
        const doneLast = {
          name: "fitchmultz__subagents__tools__intercom",
          status: "done",
          args: { kind: "object", value: { action: "last", to: "away" } },
          details: { action: "last", truncated: true, nextOffset: 5, length: 20 },
          output: JSON.stringify({ text: "hello" }),
          diagnostics: [],
          toolCall: "last-ok-1",
        };
        const doneDetail: unknown = Reflect.apply(intercom.detail, undefined, [{ call: doneLast }]);
        const renderedTexts = new Set<unknown>();
        for (const el of collectElements(doneDetail)) {
          if (isUnknownArray(el.props.children)) {
            for (const child of el.props.children) {
              renderedTexts.add(child);
            }
          } else {
            renderedTexts.add(el.props.children);
          }
        }
        assert.ok(renderedTexts.has("hello"));
        assert.ok(renderedTexts.has("truncation"));
      },
    );

    await t.test("delegation card follows live subagent status and opens on row click", () => {
      const delegateCard = cardMod.delegateCard;
      assert.ok(isRecord(delegateCard) && typeof delegateCard.item === "function");
      const doneCall = {
        name: "fitchmultz__subagents__tools__delegate",
        status: "done",
        session: "session-1",
        args: { kind: "object", value: { name: "recon-roam" } },
        subject: { action: "delegate", label: "recon-roam", conversation: "42" },
      };
      registryParts = () => [{ slot: "side", part: "subagent-pane" }];
      try {
        const cases: readonly (readonly [unknown, string, string])[] = [
          [{ kind: "unavailable" }, "delegated", "neutral"],
          [
            {
              kind: "ready",
              held: {
                data: {
                  subagents: {
                    rows: [
                      {
                        conversation: "42",
                        name: "recon-roam",
                        run: { kind: "idle" },
                        lastActivityAt: 0,
                        forked: false,
                      },
                    ],
                  },
                },
              },
            },
            "delegated",
            "neutral",
          ],
          [
            {
              kind: "ready",
              held: {
                data: {
                  subagents: {
                    rows: [
                      {
                        conversation: "42",
                        name: "recon-roam",
                        run: { kind: "busy" },
                        lastActivityAt: 10,
                        forked: false,
                      },
                    ],
                  },
                },
              },
            },
            "running",
            "neutral",
          ],
          [
            {
              kind: "ready",
              held: {
                data: {
                  subagents: {
                    rows: [
                      {
                        conversation: "42",
                        name: "recon-roam",
                        run: { kind: "idle" },
                        lastActivityAt: 20,
                        forked: false,
                      },
                    ],
                  },
                },
              },
            },
            "done",
            "positive",
          ],
          [
            {
              kind: "ready",
              held: {
                data: {
                  subagents: {
                    rows: [
                      {
                        conversation: "42",
                        name: "recon-roam",
                        run: { kind: "failed", reason: "provider_error" },
                        lastActivityAt: 30,
                        forked: false,
                      },
                    ],
                  },
                },
              },
            },
            "failedBadge",
            "negative",
          ],
          [
            {
              kind: "ready",
              held: {
                data: {
                  subagents: {
                    rows: [
                      {
                        conversation: "42",
                        name: "recon-roam",
                        run: { kind: "stopped" },
                        lastActivityAt: 40,
                        forked: false,
                      },
                    ],
                  },
                },
              },
            },
            "stopped",
            "neutral",
          ],
        ];
        const renderItem = delegateCard.item;
        for (const [agentHold, expectedStatus, expectedTone] of cases) {
          resetState();
          sessionAgent = () => agentHold;
          const card = renderStateful(() =>
            Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
          );
          const badge = card.find((el) => el.props.className === "badge");
          assert.equal(badge?.props.children, expectedStatus);
          assert.equal(badge.props["data-tone"], expectedTone);
        }
        // Archiving a finished subagent (row disappears from subagents.rows) preserves its last terminal badge.
        resetState();
        sessionAgent = () => ({
          kind: "ready",
          held: {
            data: {
              subagents: {
                rows: [
                  {
                    conversation: "42",
                    name: "recon-roam",
                    run: { kind: "idle" },
                    lastActivityAt: 99,
                    forked: false,
                  },
                ],
              },
            },
          },
        });
        const beforeArchive = renderStateful(() =>
          Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
        );
        assert.equal(
          beforeArchive.find((el) => el.props.className === "badge")?.props.children,
          "done",
        );
        sessionAgent = () => ({
          kind: "ready",
          held: { data: { subagents: { rows: [] } } },
        });
        const afterArchive = renderStateful(() =>
          Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
        );
        const archivedBadge = afterArchive.find((el) => el.props.className === "badge");
        assert.equal(archivedBadge?.props.children, "done");
        assert.equal(archivedBadge.props["data-tone"], "positive");
        // Clicking the card title button opens the subagent pane.
        resetState();
        const card = renderStateful(() =>
          Reflect.apply(renderItem, undefined, [{ call: doneCall }]),
        );
        const title = card.find((el) => el.type === "FileCard.Title");
        assert.ok(isRecord(title?.props.render) && isRecord(title.props.render.props));
        const onClick = title.props.render.props.onClick;
        assert.ok(typeof onClick === "function");
        Reflect.apply(onClick, undefined, []);
        assert.deepEqual(openedConversations, ["42"]);
      } finally {
        sessionAgent = () => ({ kind: "unavailable" });
        registryParts = () => [];
        openedConversations.length = 0;
      }
    });

    await t.test(
      "worker registers delegated children without reading unfollowed subagents.value, passes explicit tools, retries fallback, and syncs model/tools",
      async () => {
        const registerChild = capturedOptions?.registerChild;
        const syncChildModel = capturedOptions?.syncChildModel;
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
                new Error(
                  "subagents: a followed member has a value only while something follows it",
                ),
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
              existingSubagents.some((row) => row.name === input.name) ||
              (failFirstTaken && input.name === "race-name")
            ) {
              if (input.name === "race-name") {
                failFirstTaken = false;
              }
              throw Object.assign(
                new Error(`sessions: a subagent named ${String(input.name)} exists already`),
                {
                  details: { message: { key: "agentNameTaken" } },
                },
              );
            }
            addCalls.push(input);
            existingSubagents.push({
              conversation: String(input.conversation),
              name: String(input.name),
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
  },
);
