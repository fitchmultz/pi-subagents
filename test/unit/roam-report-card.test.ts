import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { compilerInvocation } from "../../scripts/typescript.mjs";
import type { InputNotice, SubagentsDurableOptions } from "../../src/durable/types.ts";
import { isRecord } from "../../src/shared/unknown.ts";

interface ElementNode {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

function collectElements(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectElements(child, out);
    }
    return out;
  }
  if (isRecord(node) && "type" in node && isRecord(node.props)) {
    out.push({ type: node.type, props: node.props });
    collectElements(node.props.children, out);
  }
  return out;
}

const VIRTUAL_PREFIX = "roam-test-stub:";

const stubModules: Record<string, string> = {
  "@earendil-works/pi-roam/v1": `
    import * as schema from "@earendil-works/pi-schema";
    export const { arr, bool, int, lit, obj, opt, str, union } = schema;
    export const oneOf = (...values) => schema.oneOf(values);
    export function checkValue(shape, value) {
      const result = schema.compile(shape).validate(value);
      return result.ok ? undefined : (result.errors[0]?.message ?? "invalid");
    }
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
        messages(def) {
          return def;
        },
      };
    }
    export function contribute(_host, _id, init) {
      init({
        registry: () => ({ value: undefined }),
        contribute: () => undefined,
      });
    }
    export function defineFacet(fn) {
      return fn;
    }
    export class TypedPath {}
    export const resolvedPath = {};
    export const until = async () => undefined;
    export const untilAborted = async () => undefined;
    export const formatNumber = (value) => String(value);
  `,
  "@earendil-works/pi-roam/v1/harness": `
    import * as schema from "@earendil-works/pi-schema";
    export const ConversationKey = schema.str({ minLength: 1 });
    export const LocationInput = schema.obj({});
    export function conversationKey(id) {
      return String(id);
    }
    export function inputDraft(sender, content, attachments, entry) {
      return { sender, content, attachments, entry };
    }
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
    export const OpenInFullIcon = () => null;
    export const SmartToyIcon = () => null;
    export const useLinkHref = () => (path) => path;
    export const useMessages = () => ({ t: (key) => key });
    export const useRegistry = () => ({});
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
  `,
  react: `
    export const useCallback = (fn) => fn;
  `,
  "react/jsx-runtime": `
    export function jsx(type, props) {
      return { type, props };
    }
    export const jsxs = jsx;
    export const Fragment = "Fragment";
  `,
};

nodeTest(
  "Roam worker inputDraft propagates usage into ReportEntry and ReportEntryView renders it",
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
        join(repoRoot, "roam/card.tsx"),
        join(repoRoot, "roam/card-words.ts"),
        join(repoRoot, "roam/checkpoint-entry.ts"),
        join(repoRoot, "roam/messages.ts"),
        join(repoRoot, "roam/plugin.ts"),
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
              export function createSubagentsDurableExtensionWithPrimitives(_p, _schema, options) {
                globalThis.__roamTestCapture?.(options);
                return { name: "subagents", tools: [], tasks: [], hooks: [], sections: [] };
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
    Reflect.set(globalThis, "__roamTestCapture", (options: SubagentsDurableOptions) => {
      capturedOptions = options;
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
    assert.ok(isRecord(workerMod) && isRecord(cardMod));

    const facet = workerMod.default;
    if (typeof facet !== "function") {
      throw new Error("Expected worker facet function export");
    }
    Reflect.apply(facet, undefined, [{}]);
    assert.ok(capturedOptions?.inputDraft !== undefined);

    // 1. Report with usage flows from worker inputDraft into ReportEntry and renders in ReportEntryView.
    const reportWithUsage: InputNotice = {
      kind: "report",
      conversation: "conv-123",
      label: "Researcher",
      outcome: "answered",
      text: "Subagent Researcher (runId 1) answered [$1.25, 150.0K tokens]: Done",
      body: "**Done**",
      usage: "$1.25, 150.0K tokens",
    };
    const draftWithUsage = capturedOptions.inputDraft(reportWithUsage);
    assert.ok(draftWithUsage.entry !== undefined);
    assert.equal(draftWithUsage.entry.kind, "fitchmultz.subagents.report");
    assert.deepEqual(draftWithUsage.entry.data, {
      body: "**Done**",
      outcome: "answered",
      usage: "$1.25, 150.0K tokens",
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

    // 2. Report without usage omits usage from ReportEntry and renders no usage div.
    const reportWithoutUsage: InputNotice = {
      kind: "report",
      conversation: "conv-123",
      label: "Researcher",
      outcome: "answered",
      text: "Subagent Researcher (runId 2) answered: Plain",
      body: "Plain",
    };
    const draftWithoutUsage = capturedOptions.inputDraft(reportWithoutUsage);
    assert.ok(draftWithoutUsage.entry !== undefined);
    assert.deepEqual(draftWithoutUsage.entry.data, { body: "Plain", outcome: "answered" });
    const renderedWithout: unknown = Reflect.apply(ReportEntryView, undefined, [
      { entry: { data: draftWithoutUsage.entry.data } },
    ]);
    const usageDivWithout = collectElements(renderedWithout).find(
      (el) => el.type === "div" && el.props.className === "usage",
    );
    assert.equal(usageDivWithout, undefined);
  },
);
