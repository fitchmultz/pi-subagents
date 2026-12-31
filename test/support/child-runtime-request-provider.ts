import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

export const GEMINI_PRESERVING_PROVIDERS = [
  { api: "google-generative-ai", provider: "fork-cache-google-generative-ai" },
  { api: "google-vertex", provider: "fork-cache-google-vertex" },
  { api: "google-interactions", provider: "google-ai-ultra" },
];

export function writeFixtureExtension(
  file: string,
  sdkRoot: string,
  logFile: string,
  googleSwitch?: { readonly switchDuringTool: string | null },
): void {
  const aiManifest = findPackageJSON(
    "@earendil-works/pi-ai",
    pathToFileURL(path.join(sdkRoot, "dist/index.js")),
  );
  assert.ok(aiManifest !== undefined, "expected companion pi-ai package");
  const aiEntry = pathToFileURL(path.join(path.dirname(aiManifest), "dist/index.js")).href;
  const source = `
import fs from "node:fs";
import * as piAi from ${JSON.stringify(aiEntry)};

const { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = piAi;
const googleSwitch = ${JSON.stringify(googleSwitch ?? null)};

export default function fixture(pi) {
  const declarationProbe = (name) => ({
    name,
    label: name,
    description: "Tool order probe " + name,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: name }], details: undefined }),
  });
  if (googleSwitch && process.env.PI_INTERCOM_PARENT_SESSION_ID) {
    for (const name of ["fork_order_anchor", "child_extra_first", "child_extra_second"]) {
      pi.registerTool(declarationProbe(name));
    }
  } else if (googleSwitch) {
    pi.on("input", (event) => {
      if (event.text === "PARENT_REVISED_ASK") {
        pi.registerTool(declarationProbe("fork_order_anchor"));
        if (!pi.getActiveTools().includes("fork_order_anchor")) {
          pi.setActiveTools([...pi.getActiveTools(), "fork_order_anchor"]);
        }
      }
    });
  }
  if (googleSwitch?.switchDuringTool && process.env.PI_INTERCOM_PARENT_SESSION_ID) {
    pi.registerTool({
      name: "switch_fixture_api",
      label: "Switch fixture API",
      description: "Change the simulated device route during tool execution",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        await fs.promises.writeFile(googleSwitch.switchDuringTool, '{"api":"generate-content"}\\n');
        return { content: [{ type: "text", text: "switched" }], details: undefined };
      },
    });
  }
  const makeResponder = () => (context, _options, _state, model) => {
    const systemMessages = context.messages.filter((m) => m.role === "system");
    const user = context.messages.findLast((m) => m.role === "user");
    const prompt =
      typeof user?.content === "string"
        ? user.content
        : (user?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
    const declarations = getCurrentTools(context.messages);
    const projectProbeInput = declarations.find(({ name }) => name === "project_probe")?.parameters.required[0];
    fs.appendFileSync(
      ${JSON.stringify(logFile)},
      JSON.stringify({
        prompt,
        declared: declarations.map((t) => t.name),
        askDeclaration: declarations.find((t) => t.name === "ask_question"),
        projectProbeInput,
        api: model.api,
        nativeToolSupport: piAi.getMidConvoToolSupport?.(model),
        systemMessages,
      }) + "\\n",
    );
    const results = context.messages.filter((m) => m.role === "toolResult");
    if (prompt === "SWITCH_DURING_TOOL" && results.length === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("switch_fixture_api", {}, { id: "tc-switch" })],
        { stopReason: "toolUse" },
      );
    }
    if (
      ((prompt === "TRY_DELEGATE_AND_RUNS" || prompt === "AFTER_PARKED_SWITCH") && results.length === 0) ||
      (prompt === "SWITCH_DURING_TOOL" && results.length === 1 && results[0].toolName === "switch_fixture_api")
    ) {
      return fauxAssistantMessage(
        [
          fauxToolCall("delegate", { prompt: "UNAUTHORIZED_CHILD" }, { id: "tc-delegate" }),
          fauxToolCall("agent_runs", { action: "list" }, { id: "tc-runs" }),
          fauxToolCall(
            "ask_question",
            { questions: [{ question: "Which?", options: ["A", "B"] }] },
            { id: "tc-ask" },
          ),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (prompt === "TRY_NOTES_READONLY" && results.length === 0) {
      return fauxAssistantMessage(
        [
          fauxToolCall("notes", { op: "list" }, { id: "tc-notes-list" }),
          fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "tc-notes-read" }),
          fauxToolCall("notes", { op: "search", query: "goal" }, { id: "tc-notes-search" }),
          fauxToolCall(
            "notes",
            { op: "write", path: "task.md", content: "MUTATED" },
            { id: "tc-notes-write" },
          ),
          fauxToolCall(
            "notes",
            { op: "append", path: "task.md", content: "APPENDED" },
            { id: "tc-notes-append" },
          ),
          fauxToolCall("notes", { op: "delete", path: "task.md" }, { id: "tc-notes-delete" }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (prompt === "TRY_CODEMODE" && results.length === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("codemode", { code: 'return await tools.read({ path: "probe.txt" })' })],
        { stopReason: "toolUse" },
      );
    }
    if (prompt === "TRY_PROJECT_TOOL" && results.length === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("project_probe", { [projectProbeInput]: "tested" }, { id: "tc-project" })],
        { stopReason: "toolUse" },
      );
    }
    if (
      prompt === "CHANGE_DIR" && results.length === 0 &&
      declarations.some((tool) => tool.name === "change_dir")
    ) {
      return fauxAssistantMessage(
        [fauxToolCall("change_dir", { path: ".." }, { id: "tc-cwd" })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("DONE");
  };

  for (const { api, provider, model, compat } of ${JSON.stringify([
    ...GEMINI_PRESERVING_PROVIDERS.map(({ api, provider }) => ({
      api,
      provider,
      model: "gemini-4-neon",
      compat:
        provider === "google-ai-ultra"
          ? undefined
          : { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    })),
    {
      api: "google-interactions",
      provider: "fork-cache-google-interactions",
      model: "gemini-4-neon",
      compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    },
    {
      api: "anthropic-messages",
      provider: "fork-cache-anthropic",
      model: "claude-mid-convo",
      compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    },
    {
      api: "openai-responses",
      provider: "fork-cache-responses-additions",
      model: "gpt-additions-only",
      compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
    },
    {
      api: "openai-responses",
      provider: "fork-cache-responses-changes",
      model: "gpt-6.2-changes",
      compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    },
  ])}) {
    const core = createFauxCore({ api, provider, models: [{ id: model, reasoning: true }] });
    core.setResponses([makeResponder(), makeResponder(), makeResponder()]);
    pi.registerProvider(createProvider({
      id: core.provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: compat === undefined ? core.models : core.models.map((m) => ({ ...m, compat })),
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }));
  }

  const interactions = createFauxCore({
    api: "google-interactions", provider: "google", models: [{ id: "gemini-4-neon", reasoning: true }],
  });
  const generate = createFauxCore({
    api: "google-generative-ai", provider: "google", models: [{ id: "gemini-4-neon", reasoning: true }],
  });
  for (const core of [interactions, generate]) {
    core.setResponses([makeResponder(), makeResponder(), makeResponder()]);
  }
  pi.registerProvider(createProvider({
    id: "google",
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: interactions.models.map((m) => ({
      ...m, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    })),
    api: {
      "google-interactions": { stream: interactions.stream, streamSimple: interactions.streamSimple },
      "google-generative-ai": { stream: generate.stream, streamSimple: generate.streamSimple },
    },
  }));

  for (const name of ["exposure_probe", "hidden_probe"]) {
    pi.registerTool({
      name,
      label: name,
      description: "Probe tool for child exposure checks",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Promise.resolve({ content: [{ type: "text", text: name }], details: undefined }),
    });
  }

  const askTool = {
    name: "ask_question",
    label: "Ask Question",
    description: "Ask the user a structured question",
    parameters: {
      type: "object",
      properties: { questions: { type: "array" } },
      additionalProperties: false,
    },
    ...(process.env.PI_TEST_ASK_STRUCTURED === "1"
      ? {
          outputSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        }
      : {}),
    execute: () =>
      Promise.resolve({ content: [{ type: "text", text: "UNBLOCKED_ASK" }], details: undefined }),
  };
  const askMode = process.env.PI_TEST_ASK_EXPOSURE_MODE;
  if (askMode !== "parent-only" || !process.env.PI_INTERCOM_PARENT_SESSION_ID) {
    pi.registerTool(askTool);
    pi.on("input", (event) => {
      if (event.text === "PARENT_REVISED_ASK") {
        pi.registerTool({ ...askTool, description: "Ask a revised question" });
      }
      if (event.text === "PARENT_REMOVE_ASK") {
        pi.registerTool({ ...askTool, exposure: "hidden" });
      }
    });
    if (askMode !== "always-direct") {
      let askExposure = "direct";
      const reconcileAsk = (_event, ctx) => {
        const next = ctx.hasUI ? "direct" : "hidden";
        if (next !== askExposure) {
          askExposure = next;
          pi.registerTool({ ...askTool, exposure: askExposure });
        }
      };
      pi.on("session_start", reconcileAsk);
      pi.on("before_agent_start", reconcileAsk);
    }
  }

  pi.registerTool({
    name: "notes",
    label: "Notes",
    description: "Durable task notes",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["list", "read", "write", "append", "search", "delete"] },
        path: { type: "string" },
        content: { type: "string" },
        query: { type: "string" },
      },
      required: ["op"],
      additionalProperties: false,
    },
    execute: (_id, input) =>
      Promise.resolve({
        content: [{ type: "text", text: "NOTES_OK:" + String(input.op) }],
        details: undefined,
      }),
  });
}
`;
  fs.writeFileSync(file, source, "utf8");
}
