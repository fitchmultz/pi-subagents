import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compilerInvocation } from "../../scripts/typescript.mjs";
import type { SubagentsDurableOptions } from "../../src/durable/types.ts";
import { isRecord } from "../../src/shared/unknown.ts";

export interface ElementNode {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
  readonly key: unknown;
}

export function collectElements(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectElements(child, out);
    }
    return out;
  }
  if (isRecord(node) && "type" in node && isRecord(node["props"])) {
    out.push({ type: node["type"], props: node["props"], key: node["key"] });
    if (node["props"]["render"] !== undefined) {
      collectElements(node["props"]["render"], out);
    }
    const children: unknown =
      typeof node["type"] === "function"
        ? Reflect.apply(node["type"], undefined, [node["props"]])
        : node["props"]["children"];
    collectElements(children, out);
  }
  return out;
}

const VIRTUAL_PREFIX = "roam-test-stub:";

const stubModules: Record<string, string> = {
  "@earendil-works/pi-roam/v1": `
    import * as schema from "@earendil-works/pi-schema";
    import { posix } from "node:path";
    export const { arr, bool, equal, int, lit, nul, obj, opt, str, union } = schema;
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
    export const GenerationTask = { definition: { name: "pi.generation" } };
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

export interface RoamWorkerState {
  harness?: unknown;
  settings?: unknown;
  adapters?: unknown;
  chatModels?: unknown;
}

export interface RoamCardHarness {
  readonly capturedOptions: SubagentsDurableOptions;
  readonly switchDeclaration: unknown;
  holdModelCatalog: (...args: unknown[]) => unknown;
  modelRows: () => readonly unknown[];
  sessionAgent: () => unknown;
  registryParts: () => readonly unknown[];
  readonly openedConversations: string[];
  readonly renderStateful: (render: () => unknown) => ElementNode[];
  readonly resetState: () => void;
  readonly restoreErrors: string[];
  readonly lockDiffs: unknown[];
  readonly cardWordsMod: Record<string, unknown>;
  readonly cardMod: Record<string, unknown>;
  readonly webMod: Record<string, unknown>;
  readonly part: unknown;
  readonly providersPart: unknown;
  readonly registration: unknown;
  readonly management: unknown;
  readonly workerState: RoamWorkerState;
}

export async function createRoamCardHarness(t: TestContext): Promise<RoamCardHarness> {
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
  assert.equal(compiled.status, 0, compiled.stderr.length > 0 ? compiled.stderr : compiled.stdout);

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
  const holdModelCatalog: (...args: unknown[]) => unknown = () =>
    assert.fail("Unexpected model catalog hold");
  const modelRows: () => readonly unknown[] = () => [];
  const sessionAgent: () => unknown = () => ({ kind: "unavailable" });
  const registryParts: () => readonly unknown[] = () => [];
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
    hold: (...args: unknown[]) => harness.holdModelCatalog(...args),
    modelRows: () => harness.modelRows(),
    sessionAgent: () => harness.sessionAgent(),
    registryParts: () => harness.registryParts(),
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
  assert.ok(isRecord(workerMod) && isRecord(cardWordsMod) && isRecord(cardMod) && isRecord(webMod));

  const facet = workerMod["default"];
  assert.ok(typeof facet === "function");
  let part: unknown;
  let providersPart: unknown;
  let registration: unknown;
  let management: unknown;
  const workerState: RoamWorkerState = {};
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
  const harness: RoamCardHarness = {
    capturedOptions,
    switchDeclaration,
    holdModelCatalog,
    modelRows,
    sessionAgent,
    registryParts,
    openedConversations,
    renderStateful,
    resetState,
    restoreErrors,
    lockDiffs,
    cardWordsMod,
    cardMod,
    webMod,
    part,
    providersPart,
    registration,
    management,
    workerState,
  };
  return harness;
}
