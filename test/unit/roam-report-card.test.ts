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
import type { InputNotice, SubagentsDurableOptions } from "../../src/durable/types.ts";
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
    export const isChordError = (error, code) => error?.code === code;
    export const withTicks = (ref, ...ticks) => ticks.every((tick) => ref.granted.has(tick)) ? ref : undefined;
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
    export const until = async () => undefined;
    export const untilAborted = async () => undefined;
    export const formatNumber = (value) => String(value);
  `,
  "@earendil-works/pi-roam/v1/harness": `
    import * as schema from "@earendil-works/pi-schema";
    export const ConversationKey = schema.str({ minLength: 1 });
    export const LocationInput = schema.obj({});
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
    export function inputDraft(sender, content, attachments, entry) {
      return { sender, content, attachments, entry };
    }
  `,
  "@earendil-works/pi-roam/v1/server": `
    export const checkLocks = () => undefined;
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
    export const hookTask = (task, input) => ({ task, input });
    export const section = (key, render, options) => ({ key, render, options });
    export const configure = async () => undefined;
    export const LiveDoc = { definition: { kind: "live", initial: () => ({}) } };
    export const AgentDoc = { definition: { kind: "agent", initial: () => ({}) } };
    export const InboxDoc = { definition: { kind: "inbox", initial: () => ({ items: [] }) } };
    export const UsageDoc = { definition: { kind: "usage", initial: () => ({ models: {}, tools: {} }) } };
    export const AssistantEntry = { kind: "assistant" };
    export const ToolResultEntry = { kind: "toolResult" };
    export const GenerationTask = { name: "gen" };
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
    export const FileCard = () => null;
    export const Heading = () => null;
    export const IconButton = () => null;
    export const Tooltip = () => null;
    export const Message = {
      Text(props) {
        return { type: "Message.Text", props };
      },
    };
  `,
  "@earendil-works/pi-roam/v1/web": `
    export const CheckRow = () => null;
    export const OpenInFullIcon = () => null;
    export const SmartToyIcon = () => null;
    export const useLinkHref = () => (path) => path;
    export const useMessages = () => ({ t: (key) => key });
    export const useRegistry = () => ({});
  `,
  "@earendil-works/pi-roam/v1/web/harness": `
    export const switchesPage = (self, kind, page) => self.capturePage(kind, page);
  `,
  "@earendil-works/pi-roam/v1/web/providers": `
    export const useSessionModels = () => ({ kind: "ready", rows: [] });
  `,
  "@earendil-works/pi-roam/v1/web/sessions": `
    export const useFailureWords = () => undefined;
  `,
  "@earendil-works/pi-roam/v1/web/subagents": `
    export const SubagentPane = () => null;
  `,
  "@earendil-works/pi-roam/v1/web/transcript": `
    export const SessionParts = { name: "session-parts" };
    export const useOpenConversation = () => () => undefined;
    export const entryRenderer = () => undefined;
    export const toolCard = () => undefined;
  `,
  react: `
    export const useCallback = (fn) => fn;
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
    Reflect.set(globalThis, "__roamTestCapture", {
      options: (options: SubagentsDurableOptions) => {
        capturedOptions = options;
      },
      toolSwitches: (...args: unknown[]) => {
        switchDeclaration = args;
      },
    });
    t.after(() => {
      hooks.deregister();
      if (prevCapture === undefined) {
        Reflect.deleteProperty(globalThis, "__roamTestCapture");
      } else {
        Reflect.set(globalThis, "__roamTestCapture", prevCapture);
      }
    });

    const workerMod: unknown = await import("../../roam/worker.ts");
    const cardMod: unknown = await import(pathToFileURL(join(outDir, "roam/card.js")).href);
    const webMod: unknown = await import(pathToFileURL(join(outDir, "roam/web.js")).href);
    assert.ok(isRecord(workerMod) && isRecord(cardMod) && isRecord(webMod));

    const facet = workerMod.default;
    assert.ok(typeof facet === "function");
    let part: unknown;
    let registration: unknown;
    let management: unknown;
    const workerState: { harness?: unknown; settings?: unknown; adapters?: unknown } = {};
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
                    return {
                      value: definition.key === "host-adapters" ? workerState.adapters : undefined,
                    };
                  },
                },
              };
            },
          };
        },
        capturePart(_kind: unknown, apply: unknown) {
          part = apply;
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
    workerState.harness = {
      moveLocation: () => assert.fail("prepare must not move the conversation"),
      location: () => parent,
      env: () => ({
        absolutePath: (path: string) => {
          if (path === "~") {
            return { ok: true, value: home };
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
    home = "/projects/parent/~";
    await assert.rejects(prepare("~/work"), /working machine did not resolve its home folder/u);
    parent.folder = "/Users";
    home = "/Users/mitch";
    assert.deepEqual(await prepare("~/../Shared"), { machine: "remote", folder: "/Users/Shared" });
    home = "~";
    await assert.rejects(prepare("~/work"), /working machine did not resolve its home folder/u);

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
          [
            "fitchmultz.subagents.anchor",
            "fitchmultz.subagents.reporter",
            "fitchmultz.subagents.checkpoint",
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
      assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
      for (const key of [noteKey, "settingsHidden"] as const) {
        assert.doesNotMatch(String(en[key]), /Fitch Pi/u);
        assert.doesNotMatch(String(de[key]), /Fitch Pi/u);
      }
      assert.match(
        String(en[noteKey]),
        /built-in Subagents plugin on.*side pane and Open buttons.*Turn off its “Start and message subagents”.*Pi Subagents tools/u,
      );
      assert.match(
        String(de[noteKey]),
        /Lass .*„Subagenten“ für den seitlichen Bereich.*„Öffnen“.*„Subagenten starten und ihnen schreiben“ aus.*Pi Subagents/u,
      );
      assert.equal(en.overseerNotes, "Review notes");
      assert.equal(de.overseerNotes, "Prüfnotizen");
      assert.equal(de.runDetails, "Auftragsdetails");
      assert.equal(de.runId, "Auftrags-ID");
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

    await t.test("both settings reads normalize switches from an older document", async () => {
      const server: unknown = await import("../../roam/server.ts");
      assert.ok(isRecord(server) && typeof server.default === "function");
      let definitions: unknown;
      Reflect.apply(server.default, undefined, [
        {
          serve() {},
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
      const store = { switches: { at: () => ({ value: doc }), get: async () => doc } };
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
    const rendered: unknown = Reflect.apply(ReportEntryView, undefined, [
      { entry: { data: draftWithUsage.entry.data } },
    ]);
    const elements = collectElements(rendered);
    const usageDiv = elements.find((el) => el.type === "div" && el.props.className === "usage");
    assert.ok(usageDiv !== undefined, "expected ReportEntryView to render usage div");
    assert.equal(usageDiv.props.children, "$1.25, 150.0K tokens");
    assert.deepEqual(
      elements.filter((el) => el.type === "code").map((el) => el.props.children),
      ["vendor/child", "/work", "parser.ts"],
    );
    assert.equal(elements.find((el) => el.type === "summary")?.props.children, "runDetails");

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
    assert.deepEqual(draftWithoutUsage.entry.data, { body: "Plain", outcome: "answered" });
    const renderedWithout: unknown = Reflect.apply(ReportEntryView, undefined, [
      { entry: { data: draftWithoutUsage.entry.data } },
    ]);
    const usageDivWithout = collectElements(renderedWithout).find(
      (el) => el.type === "div" && el.props.className === "usage",
    );
    assert.equal(usageDivWithout, undefined);
    assert.ok(!collectElements(renderedWithout).some((el) => el.type === "details"));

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
    for (const call of [directBatch, retainedBatch]) {
      assert.deepEqual(Reflect.apply(runsCard.describe, undefined, [call]), {
        kind: "agent",
        verb: { namespace: "fitchmultz.subagents", key: "handledRuns", params: [2, false] },
      });
      assert.equal(Reflect.apply(runsCard.description, undefined, [call]), "");
    }

    const CheckpointEntryView = cardMod.CheckpointEntryView;
    assert.equal(typeof CheckpointEntryView, "function");
    assert.ok(typeof CheckpointEntryView === "function");
    const check = (data: unknown) =>
      collectElements(Reflect.apply(CheckpointEntryView, undefined, [{ entry: { data } }]));
    assert.ok(
      !check({ label: "Researcher", reason: "Review the fallback" }).some(
        (el) => el.type === "details",
      ),
    );
    const draft = inputDraft({
      kind: "checkpoint",
      text: "Private model protocol",
      label: "Researcher",
      reason: "Review the fallback",
      model: "vendor/reviewer",
      childModel: "vendor/child",
      runId: 17,
      checkpointId: 42,
      changedFiles: ["parser.ts"],
      findings: [
        { kind: "bug", file: "parser.ts", why: "Drops empty input", excerpt: "+return;" },
        { kind: "bug", file: "parser.ts", why: "Skips fallback validation", excerpt: "+return;" },
      ],
      diffCommand: "git diff",
      diffExcerpt: "+return;",
      toolErrorTurns: 3,
      judgeUnavailable: "Provider timeout",
      overseerNotes: ["Check blank lines"],
    });
    const checkpoint = check(draft.entry?.data);
    assert.equal(checkpoint.find((el) => el.type === "summary")?.props.children, "reviewDetails");
    assert.deepEqual(
      checkpoint.filter((el) => el.type === "dd").map((el) => el.props.children),
      ["vendor/reviewer", "vendor/child", 17, 42, 3, "Provider timeout"],
    );
    assert.deepEqual(
      checkpoint
        .filter((el) => el.type === "dt")
        .slice(0, 2)
        .map((el) => el.props.children),
      ["reviewer", "childModel"],
    );
    const heading = (card: ElementNode[]) =>
      card.find((el) => el.props.className === "pause")?.props.children;
    assert.equal(heading(checkpoint), "paused · vendor/reviewer");
    assert.ok(checkpoint.some((el) => el.props.children === "Drops empty input"));
    assert.ok(checkpoint.some((el) => el.props.children === "Skips fallback validation"));
    const findingKeys = checkpoint
      .filter(
        (el) => el.type === "li" && typeof el.key === "string" && el.key.includes(":parser.ts:bug"),
      )
      .map((el) => el.key);
    assert.equal(new Set(findingKeys).size, 2);
    assert.ok(checkpoint.some((el) => el.props.children === "Check blank lines"));
    assert.ok(checkpoint.some((el) => el.type === "code" && el.props.children === "git diff"));
    assert.ok(checkpoint.some((el) => el.type === "pre" && el.props.children === "+return;"));
    assert.ok(!checkpoint.some((el) => el.type === "button"));
    assert.ok(!checkpoint.some((el) => el.props.children === "Private model protocol"));
    const toolErrors = check({
      label: "Researcher",
      reason: "3 consecutive turns reported tool errors.",
      childModel: "vendor/child",
      toolErrorTurns: 3,
    });
    assert.equal(heading(toolErrors), "paused");
    assert.deepEqual(
      toolErrors.filter((el) => el.type === "dt").map((el) => el.props.children),
      ["childModel", "toolErrorTurns"],
    );
  },
);
