import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findPackageJSON } from "node:module";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { backgroundCommands } from "../../src/agent/background-work.ts";
import {
  childRuntime,
  childServiceOptions,
  prepareChildServices,
  type PreparedChild,
} from "../../src/agent/child-runtime.ts";
import { changeWorkingDirExtension } from "../../src/agent/cwd.ts";
import { RUNNER_IDLE_PARK_MS, type Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { parkedState, Parking } from "../../src/agent/parking.ts";
import { runDirectory } from "../../src/agent/storage.ts";
import { isParkRequest, PARK } from "../../src/shared/parking.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { usageLaunch } from "../support/agent-launch.ts";

const GEMINI_PRESERVING_PROVIDERS = [
  { api: "google-generative-ai", provider: "fork-cache-google-generative-ai" },
  { api: "google-vertex", provider: "fork-cache-google-vertex" },
  { api: "google-interactions", provider: "google-ai-ultra" },
];

const capturedRequestValidator = compile(
  obj(
    {
      prompt: str(),
      declared: arr(str()),
      askDeclaration: opt(obj({ name: str(), description: str() }, { open: true })),
      projectProbeInput: opt(str()),
      api: opt(str()),
      nativeToolSupport: opt(str()),
      systemMessages: arr(
        obj(
          {
            toolsAdded: opt(arr(obj({ name: str(), description: str() }, { open: true }))),
            toolsRemoved: opt(arr(obj({ name: str() }, { open: true }))),
          },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
);

function writeFixtureExtension(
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

  for (const { api, provider } of ${JSON.stringify([
    ...GEMINI_PRESERVING_PROVIDERS,
    { api: "google-interactions", provider: "fork-cache-google-interactions" },
  ])}) {
    const geminiCore = createFauxCore({
      api,
      provider,
      models: [{ id: "gemini-4-neon", reasoning: true }],
    });
    const geminiProvider = createProvider({
      id: geminiCore.provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: geminiCore.models.map((m) =>
        provider === "google-ai-ultra"
          ? m
          : { ...m, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
      ),
      api: { stream: geminiCore.stream, streamSimple: geminiCore.streamSimple },
    });
    geminiCore.setResponses([makeResponder(), makeResponder(), makeResponder()]);
    pi.registerProvider(geminiProvider);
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

  const claudeCore = createFauxCore({
    api: "anthropic-messages",
    provider: "fork-cache-anthropic",
    models: [{ id: "claude-mid-convo", reasoning: true }],
  });
  const claudeProvider = createProvider({
    id: claudeCore.provider,
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: claudeCore.models.map((m) => ({
      ...m,
      compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    })),
    api: { stream: claudeCore.stream, streamSimple: claudeCore.streamSimple },
  });
  claudeCore.setResponses([makeResponder(), makeResponder(), makeResponder()]);
  pi.registerProvider(claudeProvider);

  const responsesCore = createFauxCore({
    api: "openai-responses",
    provider: "fork-cache-responses-additions",
    models: [{ id: "gpt-additions-only", reasoning: true }],
  });
  const responsesProvider = createProvider({
    id: responsesCore.provider,
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: responsesCore.models.map((m) => ({
      ...m,
      compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
    })),
    api: { stream: responsesCore.stream, streamSimple: responsesCore.streamSimple },
  });
  responsesCore.setResponses([makeResponder(), makeResponder(), makeResponder()]);
  pi.registerProvider(responsesProvider);

  const responsesChangesCore = createFauxCore({
    api: "openai-responses",
    provider: "fork-cache-responses-changes",
    models: [{ id: "gpt-6.2-changes", reasoning: true }],
  });
  const responsesChangesProvider = createProvider({
    id: responsesChangesCore.provider,
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: responsesChangesCore.models.map((m) => ({
      ...m,
      compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    })),
    api: { stream: responsesChangesCore.stream, streamSimple: responsesChangesCore.streamSimple },
  });
  responsesChangesCore.setResponses([makeResponder(), makeResponder(), makeResponder()]);
  pi.registerProvider(responsesChangesProvider);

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

function writeProjectTool(cwd: string, argument: "parentInput" | "childInput"): void {
  const extensions = path.join(cwd, ".pi", "extensions");
  fs.mkdirSync(extensions, { recursive: true });
  fs.writeFileSync(
    path.join(extensions, "project-probe.js"),
    `
const argument = ${JSON.stringify(argument)};
export default (pi) => pi.registerTool({
  name: "project_probe",
  label: "Project probe",
  description: "Use the current project's input",
  parameters: {
    type: "object",
    properties: { [argument]: { type: "string" } },
    required: [argument],
    additionalProperties: false,
  },
  execute: async (_id, input) => {
    if (typeof input[argument] !== "string") throw new Error("Missing project input: " + argument);
    return { content: [{ type: "text", text: argument + ":" + input[argument] }], details: undefined };
  },
});
`,
  );
}

function readCapturedRequests(logFile: string) {
  const raw = fs.readFileSync(logFile, "utf8").trim();
  if (raw === "") {
    return [];
  }
  return raw.split("\n").map((line) => {
    const parsed: unknown = JSON.parse(line);
    assertValid(capturedRequestValidator, parsed);
    return parsed;
  });
}

function readToolExposureSetting(settingsManager: object, name: string): unknown {
  const fn: unknown = Reflect.get(settingsManager, "getToolExposure");
  if (typeof fn !== "function") {
    return undefined;
  }
  return Reflect.apply(fn, settingsManager, [name]);
}

function withChildEnv(t: TestContext, owner: string): void {
  const prevRoot = process.env["PI_INTERCOM_ROOT_SESSION_ID"];
  const prevParent = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  process.env["PI_INTERCOM_ROOT_SESSION_ID"] = owner;
  process.env["PI_INTERCOM_PARENT_SESSION_ID"] = owner;
  t.after(() => {
    if (prevRoot === undefined) {
      delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
    } else {
      process.env["PI_INTERCOM_ROOT_SESSION_ID"] = prevRoot;
    }
    if (prevParent === undefined) {
      delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
    } else {
      process.env["PI_INTERCOM_PARENT_SESSION_ID"] = prevParent;
    }
  });
}

async function runParentTurn(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly parentDir: string;
    readonly provider: string;
    readonly model: string;
    readonly parentHasUI?: boolean | undefined;
    readonly reviseParentAsk?: boolean | undefined;
    readonly truncateBeforeFork?: boolean | undefined;
  },
) {
  const prevRoot = process.env["PI_INTERCOM_ROOT_SESSION_ID"];
  const prevParent = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
  delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  try {
    const settingsManager = sdk.SettingsManager.create(options.cwd, options.agentDir, {
      projectTrusted: true,
    });
    const jobs = backgroundCommands(sdk);
    const cwdExtension = changeWorkingDirExtension(sdk);
    const services = await sdk.createAgentSessionServices({
      cwd: options.cwd,
      agentDir: options.agentDir,
      settingsManager,
      resourceLoaderOptions: {
        additionalExtensionPaths: [runtimeEntry()],
        extensionFactories: [
          {
            name: "codemode",
            builtin: true,
            factory: sdk.createCodemodeExtension(),
          },
          { name: "tool-search", builtin: true, factory: sdk.createToolSearchExtension() },
          { name: "mcp", builtin: true, factory: sdk.createMcpExtension() },
          ...(jobs ? [{ name: "background-command", builtin: true, factory: jobs }] : []),
          ...(cwdExtension
            ? [
                {
                  name: "change-working-dir",
                  replaceable: true,
                  builtin: true,
                  factory: cwdExtension,
                },
              ]
            : []),
        ],
      },
    });
    const model = services.modelRuntime.getModel(options.provider, options.model);
    assert.ok(model !== undefined, `expected parent model ${options.provider}/${options.model}`);
    const sessionManager = sdk.SessionManager.create(options.cwd, options.parentDir);
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager: manager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services,
          sessionManager: manager,
          model,
          thinkingLevel: "off",
        })),
        services,
        diagnostics: services.diagnostics,
      }),
      { cwd: options.cwd, agentDir: options.agentDir, sessionManager },
    );
    const { session } = runtime;
    try {
      const uiContext =
        options.parentHasUI === false
          ? undefined
          : {
              ...session.extensionRunner.getUIContext(),
              select: () => Promise.resolve(undefined),
            };
      await session.bindExtensions(
        uiContext === undefined ? { mode: "print" } : { mode: "rpc", uiContext },
      );
      await session.prompt("PARENT_TURN", { expandPromptTemplates: false });
      if (options.reviseParentAsk === true) {
        await session.prompt("PARENT_REVISED_ASK", { expandPromptTemplates: false });
      }
      await session.waitForIdle();
      const sessionFile = sessionManager.getSessionFile();
      assert.ok(sessionFile !== undefined);
      let truncatedJournal: Buffer | undefined;
      if (options.truncateBeforeFork === true) {
        truncatedJournal = fs.readFileSync(sessionFile);
        await session.prompt("PARENT_REMOVE_ASK", { expandPromptTemplates: false });
        await session.waitForIdle();
      }
      return {
        sessionFile,
        sessionId: sessionManager.getSessionId(),
        branch: sessionManager.getBranch(),
        truncatedJournal,
      };
    } finally {
      // The parent starts real extensions; native runtime shutdown closes their broker and watches.
      await runtime.dispose();
    }
  } finally {
    if (prevRoot !== undefined) {
      process.env["PI_INTERCOM_ROOT_SESSION_ID"] = prevRoot;
    }
    if (prevParent !== undefined) {
      process.env["PI_INTERCOM_PARENT_SESSION_ID"] = prevParent;
    }
  }
}

type FixtureSDK = Awaited<ReturnType<typeof loadSDK>>;
const CHILD_FIXTURE_ID = "child-run-1";

async function openChildFixture(
  sdk: FixtureSDK,
  launch: Launch,
  base: string,
  waking = false,
  prepared?: PreparedChild,
) {
  const token = waking ? "test-wake" : "test-token";
  const parking = new Parking(base, launch, token, sdk);
  const manager = parking.open();
  assert.equal(parking.saved !== undefined, waking, "expected the native parked snapshot on wake");
  const bound: { api?: ExtensionAPI } = {};
  const runtime = await sdk.createAgentSessionRuntime(
    childRuntime(
      sdk,
      launch,
      {
        directory: runDirectory(base, launch.rootId),
        token,
        saved: parking.saved,
        started: (pi) => {
          bound.api = pi;
        },
        tool: () => {
          // Tool execution events are not under test here.
        },
      },
      prepared,
    ),
    { cwd: launch.cwd, agentDir: launch.agentDir, sessionManager: manager },
  );
  await runtime.session.bindExtensions({ mode: "print" });
  assert.ok(bound.api !== undefined);
  parking.adopt();
  return { runtime, parking, api: bound.api };
}

function hasNativeAcquire(
  session: object,
): session is { acquireWorkingSession: (options: object) => unknown } {
  return "acquireWorkingSession" in session && typeof session.acquireWorkingSession === "function";
}

async function parkChildFixture(
  t: TestContext,
  { runtime, parking, api }: Awaited<ReturnType<typeof openChildFixture>>,
): Promise<void> {
  const errors: string[] = [];
  const actor = {
    pi: api,
    busy: false,
    quiet: () => true,
    errors,
    signal: new AbortController().signal,
  };
  // The broker normally acknowledges its input fence. The native cut and wake stay real.
  const fences: boolean[] = [];
  const unsubscribe = api.events.on(PARK, (request) => {
    if (isParkRequest(request)) {
      fences.push(request.park);
      request.reply(Promise.resolve(true));
    }
  });
  const session = runtime.session;
  assert.ok(hasNativeAcquire(session));
  const acquire = t.mock.method(session, "acquireWorkingSession");
  let now = Math.ceil(performance.now());
  const clock = t.mock.method(performance, "now", () => now);
  try {
    assert.equal(await parking.park(runtime, actor), "resident");
    assert.deepEqual(fences, [], "initial idle observation does not fence broker input");
    now += RUNNER_IDLE_PARK_MS - 1;
    assert.equal(await parking.park(runtime, actor), "resident");
    assert.deepEqual(fences, [], "broker input stays open throughout the idle interval");
    now += 1;
    assert.equal(await parking.park(runtime, actor), "exit-parked", errors.join("; "));
    assert.deepEqual(fences, [true], "parking fences broker input once after the idle interval");
    assert.deepEqual(
      acquire.mock.calls.map(({ arguments: args }) => args),
      [
        [{ boundary: "settled", entries: "journal", signal: actor.signal }],
        [{ boundary: "settled", entries: "journal" }],
      ],
    );
  } finally {
    acquire.mock.restore();
    clock.mock.restore();
    unsubscribe();
  }
}

interface ScenarioOptions {
  readonly context: "fresh" | "fork";
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly switchGoogleApi?: "between-runs" | "during-tool" | "parked" | undefined;
  readonly legacyFork?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly parentHasUI?: boolean | undefined;
  readonly askExposureMode?: "dynamic-ui" | "always-direct" | "parent-only" | undefined;
  readonly reviseParentAsk?: boolean | undefined;
  readonly structuredAsk?: boolean | undefined;
  readonly codemode?: "on" | "only";
  readonly disableToolSearch?: boolean;
  readonly differentProject?: boolean | undefined;
}

function fixtureEnvironment(t: TestContext, options: ScenarioOptions): void {
  const prevAskMode = process.env["PI_TEST_ASK_EXPOSURE_MODE"];
  const prevAskStructured = process.env["PI_TEST_ASK_STRUCTURED"];
  if (options.askExposureMode !== undefined) {
    process.env["PI_TEST_ASK_EXPOSURE_MODE"] = options.askExposureMode;
  } else {
    delete process.env["PI_TEST_ASK_EXPOSURE_MODE"];
  }
  if (options.structuredAsk === true) {
    process.env["PI_TEST_ASK_STRUCTURED"] = "1";
  } else {
    delete process.env["PI_TEST_ASK_STRUCTURED"];
  }
  t.after(() => {
    if (prevAskMode === undefined) {
      delete process.env["PI_TEST_ASK_EXPOSURE_MODE"];
    } else {
      process.env["PI_TEST_ASK_EXPOSURE_MODE"] = prevAskMode;
    }
    if (prevAskStructured === undefined) {
      delete process.env["PI_TEST_ASK_STRUCTURED"];
    } else {
      process.env["PI_TEST_ASK_STRUCTURED"] = prevAskStructured;
    }
  });
}

async function runChildPrompts(
  t: TestContext,
  sdk: FixtureSDK,
  launch: Launch,
  paths: {
    readonly base: string;
    readonly googleApi: string;
    readonly parent:
      | {
          readonly sessionFile: string;
          readonly truncatedJournal: Buffer | undefined;
        }
      | undefined;
  },
  options: ScenarioOptions,
) {
  if (options.switchGoogleApi === "between-runs") {
    fs.writeFileSync(paths.googleApi, '{"api":"generate-content"}\n');
  }
  let child = await openChildFixture(sdk, launch, paths.base);
  t.after(() => child.runtime.dispose());
  await child.runtime.session.prompt(options.prompt, { expandPromptTemplates: false });
  await child.runtime.session.waitForIdle();
  if (options.switchGoogleApi === "parked") {
    await parkChildFixture(t, child);
    if (paths.parent?.truncatedJournal !== undefined) {
      // Restore the owner journal to a point before it removed ask_question and forked the child.
      fs.writeFileSync(paths.parent.sessionFile, paths.parent.truncatedJournal);
    } else if (paths.parent !== undefined) {
      // A new launch carries its own anchor, so the owner journal need not exist when it wakes.
      fs.renameSync(paths.parent.sessionFile, `${paths.parent.sessionFile}.unavailable`);
    }
    fs.writeFileSync(paths.googleApi, '{"api":"generate-content"}\n');
    child = await openChildFixture(sdk, launch, paths.base, true);
  }
  if (options.switchGoogleApi === "between-runs") {
    fs.writeFileSync(paths.googleApi, '{"api":"interactions"}\n');
  }
  const resumePrompt =
    options.switchGoogleApi === "parked" ? "AFTER_PARKED_SWITCH" : "AFTER_GOOGLE_SWITCH";
  if (options.switchGoogleApi === "between-runs" || options.switchGoogleApi === "parked") {
    await child.runtime.session.prompt(resumePrompt, { expandPromptTemplates: false });
    await child.runtime.session.waitForIdle();
  }
  return { runtime: child.runtime, resumePrompt };
}

function writeFixtureSettings(
  root: string,
  agentDir: string,
  sdkRoot: string,
  options: ScenarioOptions,
) {
  const logFile = path.join(root, "requests.jsonl");
  const fixtureExt = path.join(root, "fixture-ext.mjs");
  const googleApiFile = path.join(agentDir, "google-api.json");
  writeFixtureExtension(
    fixtureExt,
    sdkRoot,
    logFile,
    options.switchGoogleApi === undefined || options.switchGoogleApi === "between-runs"
      ? undefined
      : { switchDuringTool: options.switchGoogleApi === "during-tool" ? googleApiFile : null },
  );

  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions:
        options.disableToolSearch === true ? [fixtureExt, "-builtin:tool-search"] : [fixtureExt],
      defaultProjectTrust: "always",
      retry: { enabled: false },
      compaction: { enabled: false },
      defaultTools:
        options.codemode === undefined ? ["+tool_search"] : ["+tool_search", "+codemode"],
      codemode: options.codemode === undefined ? undefined : { mode: options.codemode },
      subagents: {
        toolExposure: {
          exposure_probe: "deferred",
          hidden_probe: "hidden",
        },
      },
    }),
  );
  return { logFile, googleApiFile };
}

function prepareChildFixture(
  sdk: FixtureSDK,
  paths: {
    readonly cwd: string;
    readonly runDir: string;
    readonly agentDir: string;
    readonly sdkRoot: string;
  },
  options: ScenarioOptions,
  parent: Awaited<ReturnType<typeof runParentTurn>> | undefined,
): Launch {
  const { cwd, runDir, agentDir, sdkRoot } = paths;
  const owner = parent?.sessionId ?? "parent-session-fork-cache";
  const inherited = parent?.branch ?? [];
  const sessionManager = sdk.SessionManager.create(cwd, runDir);
  const sessionFile = sessionManager.getSessionFile();
  const header = sessionManager.getHeader();
  assert.ok(sessionFile !== undefined && header !== null);
  fs.writeFileSync(
    sessionFile,
    [{ ...header, parentSession: parent?.sessionFile }, ...inherited]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
    "utf8",
  );
  return {
    version: 1,
    id: CHILD_FIXTURE_ID,
    rootId: CHILD_FIXTURE_ID,
    owner,
    cwd,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionFile,
    sessionId: sessionManager.getSessionId(),
    prompt: options.prompt,
    context: options.context,
    ...(options.context === "fork" && options.legacyFork !== true
      ? { forkParentEntryId: inherited.at(-1)?.id ?? null }
      : {}),
    provider: options.provider,
    model: options.model,
    thinking: "off",
    trusted: true,
    ...(options.readOnly === true ? { readOnly: true } : {}),
    createdAt: Date.now(),
  };
}

async function runChildScenario(t: TestContext, options: ScenarioOptions) {
  fixtureEnvironment(t, options);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const parentCwd = options.differentProject === true ? path.join(root, "parent-project") : cwd;
  const agentDir = path.join(root, "agent");
  const parentDir = path.join(root, "parent");
  const runDir = runDirectory(root, CHILD_FIXTURE_ID);
  for (const dir of [cwd, agentDir, parentDir, runDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (parentCwd !== cwd) {
    writeProjectTool(parentCwd, "parentInput");
    writeProjectTool(cwd, "childInput");
  }
  if (options.prompt === "TRY_CODEMODE") {
    fs.writeFileSync(path.join(cwd, "probe.txt"), "CHILD_SCRIPT_READ");
  }
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const { logFile, googleApiFile } = writeFixtureSettings(root, agentDir, sdkRoot, options);
  const parent =
    options.context === "fork"
      ? await runParentTurn(sdk, {
          cwd: parentCwd,
          agentDir,
          parentDir,
          provider: options.provider,
          model: options.model,
          parentHasUI: options.parentHasUI,
          reviseParentAsk: options.reviseParentAsk,
          truncateBeforeFork: options.legacyFork,
        })
      : undefined;
  const launch = prepareChildFixture(sdk, { cwd, runDir, agentDir, sdkRoot }, options, parent);
  withChildEnv(t, launch.owner);

  const { runtime, resumePrompt } = await runChildPrompts(
    t,
    sdk,
    launch,
    { base: root, googleApi: googleApiFile, parent },
    options,
  );

  const hostExposes =
    typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") === "function";
  if (process.env["PI_COMPAT_HOST"] === "fork") {
    assert.equal(hostExposes, true, "the qualified fork has the toolExposure setting");
  }
  const requests = readCapturedRequests(logFile);
  return {
    hostExposes,
    hasBuiltinCwd: typeof sdk.createChangeWorkingDirExtension === "function",
    cwdOwners: runtime.services.resourceLoader
      .getExtensions()
      .extensions.filter((extension) => extension.tools.has("change_dir"))
      .map((extension) => extension.path),
    root,
    settingsManager: runtime.services.settingsManager,
    parentRequest: requests.findLast(
      (r) => r.prompt === "PARENT_TURN" || r.prompt === "PARENT_REVISED_ASK",
    ),
    parentRemovalRequest: requests.find((r) => r.prompt === "PARENT_REMOVE_ASK"),
    childRequests: requests.filter((r) => r.prompt === options.prompt),
    afterGoogleSwitch: requests.find((r) => r.prompt === resumePrompt),
    toolResults: runtime.session.messages.filter((message) => message.role === "toolResult"),
  };
}

nodeDescribe("child-runtime fork prompt-cache tool preservation", () => {
  nodeIt(
    "refreshes only user packages on an opted-in wake, including prepared continuations",
    async (t) => {
      const sdkRoot = packageRoot();
      const sdk = await loadSDK(sdkRoot);
      if (!sdk.readWorkingSession) {
        t.skip("This Pi host keeps children resident");
        return;
      }
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-")));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const cwd = path.join(root, "project");
      const agentDir = path.join(root, "agent");
      const runDir = runDirectory(root, CHILD_FIXTURE_ID);
      const retired = path.join(agentDir, "git/github.com/example/retired");
      const bundle = path.join(root, "bundle");
      const trace = path.join(root, "git.trace");
      // Let Pi try to acquire a missing source, but never allow a network transport.
      t.mock.property(process, "env", {
        ...process.env,
        PI_OFFLINE: "0",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_TRACE: trace,
      });
      for (const dir of [path.join(cwd, ".pi"), runDir, retired, path.join(bundle, "extensions")]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const scenario = {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_TURN",
      } as const;
      writeFixtureSettings(root, agentDir, sdkRoot, scenario);
      const settings = path.join(agentDir, "settings.json");
      const original = sdk.SettingsManager.create(cwd, agentDir).getGlobalSettings();
      const old = ["git:github.com/example/retired", { source: bundle, extensions: [] }];
      fs.writeFileSync(settings, JSON.stringify({ ...original, packages: old }));
      const project = path.join(cwd, ".pi/settings.json");
      fs.writeFileSync(project, JSON.stringify({ subagents: { refreshPackagesOnWake: true } }));
      const launch = prepareChildFixture(
        sdk,
        { cwd, runDir, agentDir, sdkRoot },
        scenario,
        undefined,
      );
      withChildEnv(t, launch.owner);
      const initial = await openChildFixture(sdk, launch, root);
      t.after(() => initial.runtime.dispose());
      assert.deepEqual(initial.runtime.services.settingsManager.getPackages(), old);
      await initial.runtime.session.prompt(launch.prompt);
      await initial.runtime.session.waitForIdle();
      await parkChildFixture(t, initial);
      const snapshot = () => parkedState(runDir, launch, sdk.readWorkingSession)?.saved;
      fs.writeFileSync(settings, JSON.stringify({ packages: [bundle] }));
      const restore = childServiceOptions(sdk, launch, snapshot());
      assert.ok(!Object.hasOwn(restore, "startupProvider"));
      const unchanged = await sdk.createAgentSessionServices(restore);
      assert.deepEqual(
        unchanged.settingsManager.getPackages(),
        old,
        "project opt-in has no effect",
      );
      fs.rmSync(retired, { recursive: true });
      fs.writeFileSync(
        path.join(bundle, "extensions/wake.js"),
        'export default pi => pi.registerCommand("wake-probe", { handler() {} });',
      );
      fs.writeFileSync(
        settings,
        JSON.stringify({ packages: [bundle], subagents: { refreshPackagesOnWake: true } }),
      );
      const prepared = await prepareChildServices(sdk, launch, snapshot());
      assert.deepEqual(prepared.services.settingsManager.getPackages(), [bundle]);
      const woke = await openChildFixture(sdk, launch, root, true, prepared);
      t.after(() => woke.runtime.dispose());
      const { resourceLoader, settingsManager } = woke.runtime.services;
      assert.ok(
        resourceLoader.getExtensions().extensions.some((ext) => ext.commands.has("wake-probe")),
      );
      assert.deepEqual(settingsManager.getGlobalSettings().packages, [bundle]);
      assert.equal(readToolExposureSetting(settingsManager, "exposure_probe"), "deferred");
      assert.doesNotMatch(
        fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "",
        /clone .*example\/retired/,
      );
    },
  );

  nodeIt("leaves unpinned preflight on the complete provider snapshot", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-preflight-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sdk = await loadSDK(packageRoot());
    const target = { cwd: root, agentDir: root, entry: runtimeEntry(), trusted: false };
    for (const request of [target, { ...target, provider: "   " }]) {
      assert.ok(!Object.hasOwn(childServiceOptions(sdk, request, undefined), "startupProvider"));
    }
  });

  nodeIt("pins the child provider and registers a read-only request projection", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-child-hooks-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const launch = { ...usageLaunch(path.join(root, "session.jsonl")), entry: runtimeEntry() };
    withChildEnv(t, launch.owner);
    const sdk = await loadSDK(packageRoot());
    let subscriptions: () => readonly unknown[][] = () => [];
    const prepared = await prepareChildServices(
      {
        ...sdk,
        createAgentSessionServices(options) {
          assert.equal("startupProvider" in options && options.startupProvider, launch.provider);
          const loader = options.resourceLoaderOptions;
          const factories = loader?.extensionFactories ?? [];
          const bind = factories.at(-1);
          assert.ok(typeof bind === "function");
          return sdk.createAgentSessionServices({
            ...options,
            resourceLoaderOptions: {
              ...loader,
              extensionFactories: [
                ...factories.slice(0, -1),
                (pi) => {
                  const on = t.mock.method(pi, "on");
                  subscriptions = () => on.mock.calls.map((call) => call.arguments);
                  return bind(pi);
                },
              ],
            },
          });
        },
      },
      launch,
      undefined,
    );
    prepared.bind(launch, {
      directory: root,
      token: "test",
      saved: undefined,
      started: () => assert.fail("unexpected session start"),
      tool: () => assert.fail("unexpected tool execution"),
    });
    assert.deepEqual(
      subscriptions()
        .filter(([type]) => type === "context_with_system")
        .map((args) => args[2]),
      [{ readOnly: true }],
    );
  });

  nodeIt(
    "honors a disabled tool-search builtin even when defaultTools names its tool",
    async (t) => {
      const { childRequests } = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_TURN",
        disableToolSearch: true,
      });
      const first = childRequests[0];
      assert.ok(first !== undefined && first.declared.includes("read"));
      assert.ok(!first.declared.includes("tool_search"));
    },
  );

  nodeIt("keeps direct tools callable through scripts in codemode-only children", async (t) => {
    const { childRequests, toolResults } = await runChildScenario(t, {
      context: "fresh",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_CODEMODE",
      codemode: "only",
    });
    const first = childRequests[0];
    assert.ok(first !== undefined && first.declared.includes("codemode"));
    assert.ok(!first.declared.includes("read"));
    const script = toolResults.find((result) => result.toolName === "codemode");
    assert.ok(script !== undefined && !script.isError);
    assert.match(JSON.stringify(script.content), /CHILD_SCRIPT_READ/u);
  });

  nodeIt("keeps matching Codemode declarations without appending their hints again", async (t) => {
    const { parentRequest, childRequests } = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "CODEMODE_FORK_TURN",
      codemode: "on",
      reviseParentAsk: true,
      structuredAsk: true,
    });
    const firstChild = childRequests[0];
    assert.ok(parentRequest !== undefined && firstChild !== undefined);
    assert.ok(
      parentRequest.declared.includes("codemode") && firstChild.declared.includes("codemode"),
    );
    const parentTools = parentRequest.systemMessages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
    const childTools = firstChild.systemMessages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
    const delta = childTools.slice(parentTools.length);
    for (const name of ["notes", "delegate", "agent_runs", "ask_question"]) {
      const parentDeclaration = parentTools.findLast((tool) => tool.name === name);
      const declaration = childTools.findLast((tool) => tool.name === name);
      assert.ok(parentDeclaration !== undefined && declaration !== undefined);
      const hint = /\n\nCodemode(?:: | returns )/gu;
      const parentHints = [...parentDeclaration.description.matchAll(hint)].length;
      const childHints = [...declaration.description.matchAll(hint)].length;
      if (name === "ask_question") {
        assert.equal(childHints, 1, "structured ask_question must have exactly one Codemode hint");
      } else {
        assert.equal(childHints, parentHints, `${name} must not append another Codemode hint`);
        assert.ok(childHints <= 1, `${name} must have at most one Codemode hint`);
      }
      assert.equal(declaration.description, parentDeclaration.description);
      assert.deepEqual(
        delta.filter((tool) => tool.name === name),
        [],
        `${name} must retain its parent declaration`,
      );
    }
  });

  nodeIt("advertises and executes the child project's schema for a same-name tool", async (t) => {
    const { parentRequest, childRequests, toolResults } = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_PROJECT_TOOL",
      differentProject: true,
    });
    assert.ok(parentRequest !== undefined);
    assert.equal(parentRequest.projectProbeInput, "parentInput");
    const firstChild = childRequests[0];
    assert.ok(firstChild !== undefined);
    const result = toolResults.find(({ toolCallId }) => toolCallId === "tc-project");
    assert.equal(result?.isError, false, JSON.stringify(result?.content));
    assert.equal(firstChild.projectProbeInput, "childInput");
    assert.deepEqual(result.content, [{ type: "text", text: "childInput:tested" }]);
    assert.ok(
      firstChild.systemMessages
        .slice(parentRequest.systemMessages.length)
        .flatMap(({ toolsAdded }) => toolsAdded ?? [])
        .some(({ name }) => name === "project_probe"),
      "the child redeclares the conflicting inherited tool",
    );
  });

  for (const { provider } of GEMINI_PRESERVING_PROVIDERS) {
    nodeIt(`preserves and guards parent tools on a ${provider} fork`, async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider,
        model: "gemini-4-neon",
        prompt: "TRY_DELEGATE_AND_RUNS",
      });
      const parentRequest = result.parentRequest;
      const firstRequest = result.childRequests[0];
      assert.ok(parentRequest !== undefined && firstRequest !== undefined);
      const expectedDeclared = result.hostExposes
        ? parentRequest.declared.filter((name) => name !== "hidden_probe")
        : parentRequest.declared;
      assert.deepEqual(firstRequest.declared, expectedDeclared);
      assert.equal(firstRequest.declared.includes("delegate"), true);
      assert.equal(firstRequest.declared.includes("agent_runs"), true);
      assert.equal(firstRequest.declared.includes("ask_question"), true);
      assert.equal(firstRequest.declared.includes("exposure_probe"), true);

      const laterSystems = firstRequest.systemMessages.slice(1);
      for (const sys of laterSystems) {
        assert.deepEqual(sys.toolsAdded ?? [], []);
        const removedNames = (sys.toolsRemoved ?? []).map((tool) => tool.name);
        assert.deepEqual(removedNames, result.hostExposes ? ["hidden_probe"] : []);
      }

      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }

      const delegateResult = result.toolResults.find((m) => m.toolName === "delegate");
      const runsResult = result.toolResults.find((m) => m.toolName === "agent_runs");
      const askResult = result.toolResults.find((m) => m.toolName === "ask_question");
      assert.ok(
        delegateResult !== undefined && runsResult !== undefined && askResult !== undefined,
      );
      assert.equal(delegateResult.isError, true);
      assert.equal(runsResult.isError, true);
      assert.equal(askResult.isError, true);
      assert.match(
        JSON.stringify(delegateResult.content),
        /Only (?:a main session|main sessions) may delegate/u,
      );
      assert.match(
        JSON.stringify(runsResult.content),
        /Only (?:a main session|main sessions) may delegate/u,
      );
      assert.match(JSON.stringify(askResult.content), /ask_question/u);
    });
  }

  nodeIt(
    "removes guarded tools on a Gemini Interactions fork only when the host reports native tool changes",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-google-interactions",
        model: "gemini-4-neon",
        prompt: "GEMINI_INTERACTIONS_FORK_TURN",
      });
      const { parentRequest, childRequests } = result;
      const firstRequest = childRequests[0];
      assert.ok(parentRequest !== undefined && firstRequest !== undefined);
      assert.ok(parentRequest.declared.includes("delegate"));
      assert.ok(parentRequest.declared.includes("agent_runs"));

      // Official Pi lacks getMidConvoToolSupport and only supports stateless Ultra Interactions,
      // so NON_MID_CONVO_TOOL_APIS preserves the parent's cached tool prefix even when compat flags are set.
      // Updated Fitch Pi reports "changes" via getMidConvoToolSupport and removes guarded tools natively.
      const removesTools = parentRequest.nativeToolSupport === "changes";
      assert.equal(firstRequest.declared.includes("delegate"), !removesTools);
      assert.equal(firstRequest.declared.includes("agent_runs"), !removesTools);
      assert.equal(firstRequest.declared.includes("ask_question"), !removesTools);
      const removed = firstRequest.systemMessages
        .slice(1)
        .flatMap((message) => message.toolsRemoved ?? [])
        .map((tool) => tool.name)
        .filter((name) => name === "delegate" || name === "agent_runs" || name === "ask_question")
        .sort();
      assert.deepEqual(removed, removesTools ? ["agent_runs", "ask_question", "delegate"] : []);
      if (removesTools && result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );

  nodeIt(
    "preserves inherited guarded declarations on Google fallback and removes them when the same child switches back",
    async (t) => {
      const sdk = await loadSDK(packageRoot());
      if (sdk.resolveRequestModel === undefined) {
        t.skip("This Pi host does not support Google request API selection");
        return;
      }
      const { parentRequest, childRequests, afterGoogleSwitch, toolResults } =
        await runChildScenario(t, {
          context: "fork",
          provider: "google",
          model: "gemini-4-neon",
          prompt: "TRY_DELEGATE_AND_RUNS",
          switchGoogleApi: "between-runs",
          askExposureMode: "parent-only",
          codemode: "on",
        });
      const first = childRequests[0];
      assert.ok(
        parentRequest !== undefined && first !== undefined && afterGoogleSwitch !== undefined,
      );
      assert.equal(first.api, "google-generative-ai");
      assert.equal(afterGoogleSwitch.api, "google-interactions");
      for (const name of ["delegate", "agent_runs", "ask_question"]) {
        assert.ok(parentRequest.declared.includes(name));
        assert.ok(
          first.declared.includes(name),
          `${name} must keep its inherited declaration on the fallback`,
        );
        assert.ok(
          !afterGoogleSwitch.declared.includes(name),
          `${name} can be removed on Interactions`,
        );
        assert.equal(
          toolResults.find(({ toolName }) => toolName === name)?.isError,
          true,
          `${name} remains blocked`,
        );
      }
      assert.deepEqual(first.askDeclaration, parentRequest.askDeclaration);
    },
  );

  for (const scenario of [
    { name: "after an in-flight tool switch", mode: "during-tool" },
    { name: "after waking a new parked fork without its parent journal", mode: "parked" },
  ] as const) {
    nodeIt(`restores the original GenerateContent tool order ${scenario.name}`, async (t) => {
      const { mode } = scenario;
      const sdk = await loadSDK(packageRoot());
      if (sdk.resolveRequestModel === undefined) {
        t.skip("This Pi host does not support Google request API selection");
        return;
      }
      const { parentRequest, childRequests, afterGoogleSwitch, toolResults } =
        await runChildScenario(t, {
          context: "fork",
          provider: "google",
          model: "gemini-4-neon",
          prompt: mode === "during-tool" ? "SWITCH_DURING_TOOL" : "PARKED_ON_INTERACTIONS",
          switchGoogleApi: mode,
          askExposureMode: "parent-only",
          reviseParentAsk: true,
          codemode: "on",
        });
      const first = childRequests[0];
      const fallback = mode === "during-tool" ? childRequests[1] : afterGoogleSwitch;
      assert.ok(
        parentRequest?.askDeclaration !== undefined &&
          first !== undefined &&
          fallback !== undefined,
      );
      assert.equal(first.api, "google-interactions");
      assert.equal(fallback.api, "google-generative-ai");
      assert.deepEqual(fallback.askDeclaration, parentRequest.askDeclaration);
      const shared = parentRequest.declared.filter((name) => fallback.declared.includes(name));
      const extras = fallback.declared.filter((name) => !parentRequest.declared.includes(name));
      assert.ok(shared.includes("fork_order_anchor"));
      assert.ok(shared.indexOf("delegate") < shared.indexOf("fork_order_anchor"));
      assert.deepEqual(
        extras.filter((name) => name.startsWith("child_extra_")),
        ["child_extra_first", "child_extra_second"],
      );
      assert.deepEqual(fallback.declared, [...shared, ...extras]);
      for (const name of ["delegate", "agent_runs", "ask_question"]) {
        assert.ok(!first.declared.includes(name), `${name} must be hidden on Interactions`);
        assert.ok(
          fallback.declared.includes(name),
          `${name} must be restored on the very next request`,
        );
        assert.equal(
          toolResults.find(({ toolName }) => toolName === name)?.isError,
          true,
          `${name} remains blocked`,
        );
      }
    });
  }

  nodeIt(
    "does not restore guarded tools from a truncated parent journal for a legacy parked fork",
    async (t) => {
      const sdk = await loadSDK(packageRoot());
      if (sdk.resolveRequestModel === undefined) {
        t.skip("This Pi host does not support Google request API selection");
        return;
      }
      const { parentRequest, parentRemovalRequest, afterGoogleSwitch, toolResults } =
        await runChildScenario(t, {
          context: "fork",
          provider: "google",
          model: "gemini-4-neon",
          prompt: "PARKED_ON_INTERACTIONS",
          switchGoogleApi: "parked",
          legacyFork: true,
          askExposureMode: "parent-only",
          codemode: "on",
        });
      assert.ok(parentRequest?.askDeclaration !== undefined && afterGoogleSwitch !== undefined);
      assert.ok(parentRemovalRequest !== undefined);
      assert.equal(parentRemovalRequest.askDeclaration, undefined);
      assert.equal(afterGoogleSwitch.api, "google-generative-ai");
      for (const name of ["delegate", "agent_runs", "ask_question"]) {
        assert.ok(!afterGoogleSwitch.declared.includes(name));
        assert.equal(toolResults.find(({ toolName }) => toolName === name)?.isError, true);
      }
    },
  );

  nodeIt(
    "keeps fresh children hiding delegate/agent_runs and applying subagents.toolExposure",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.ok(firstRequest.declared.includes("tool_search"));
      assert.ok(firstRequest.declared.includes("read"));
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("exposure_probe"), false);
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );

  nodeIt(
    "keeps forked children on mid-convo-tool-capable models hiding delegate/agent_runs and applying subagents.toolExposure",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-anthropic",
        model: "claude-mid-convo",
        prompt: "CLAUDE_FORK_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );

  nodeIt(
    "preserves parent tools, including a revised ask_question, on additions-only forks",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-responses-additions",
        model: "gpt-additions-only",
        prompt: "TRY_DELEGATE_AND_RUNS",
        reviseParentAsk: true,
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), true);
      assert.equal(firstRequest.declared.includes("agent_runs"), true);
      assert.equal(
        result.parentRequest?.systemMessages
          .slice(1)
          .flatMap((message) => message.toolsAdded ?? [])
          .some((tool) => tool.name === "ask_question"),
        true,
        "the parent revised ask_question after its first turn",
      );
      assert.equal(firstRequest.askDeclaration?.description, "Ask a revised question");
      const delegateResult = result.toolResults.find((m) => m.toolName === "delegate");
      assert.equal(delegateResult?.isError, true);
    },
  );

  nodeIt("replays and blocks ask_question when only the parent registered it", async (t) => {
    const result = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_DELEGATE_AND_RUNS",
      askExposureMode: "parent-only",
      codemode: "on",
    });
    const firstChild = result.childRequests[0];
    const parentAsk = result.parentRequest?.askDeclaration;
    assert.ok(firstChild !== undefined && parentAsk !== undefined);
    assert.deepEqual(firstChild.askDeclaration, parentAsk);
    assert.equal(
      firstChild.systemMessages
        .slice(1)
        .some(
          ({ toolsAdded, toolsRemoved }) =>
            toolsAdded?.some(({ name }) => name === "ask_question") === true ||
            toolsRemoved?.some(({ name }) => name === "ask_question") === true,
        ),
      false,
    );
    const askResult = result.toolResults.find((message) => message.toolName === "ask_question");
    assert.equal(askResult?.isError, true);
    assert.match(JSON.stringify(askResult.content), /run headless without a user dialog UI/u);
  });

  nodeIt(
    "keeps forked children on OpenAI Responses models with supportsAdditionalTools hiding delegate/agent_runs",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-responses-changes",
        model: "gpt-6.2-changes",
        prompt: "RESPONSES_CHANGES_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      assert.equal(firstRequest.declared.includes("ask_question"), false);
    },
  );

  nodeIt(
    "hides ask_question on fresh children and mid-convo-capable forks even when ask-question registers direct in headless children",
    async (t) => {
      const fresh = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_ALWAYS_DIRECT_ASK",
        askExposureMode: "always-direct",
      });
      assert.equal(fresh.childRequests[0]?.declared.includes("ask_question"), false);

      const claudeFork = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-anthropic",
        model: "claude-mid-convo",
        prompt: "CLAUDE_FORK_ALWAYS_DIRECT_ASK",
        askExposureMode: "always-direct",
      });
      assert.equal(claudeFork.parentRequest?.declared.includes("ask_question"), true);
      assert.equal(claudeFork.childRequests[0]?.declared.includes("ask_question"), false);
    },
  );

  nodeIt(
    "does not add ask_question to a non-mid-convo fork when a headless parent never declared it",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "HEADLESS_PARENT_FORK",
        parentHasUI: false,
      });
      const firstChild = result.childRequests[0];
      assert.ok(firstChild !== undefined);
      assert.equal(result.parentRequest?.declared.includes("ask_question"), false);
      assert.equal(firstChild.declared.includes("ask_question"), false);
      for (const sys of firstChild.systemMessages.slice(1)) {
        assert.deepEqual(sys.toolsAdded ?? [], []);
      }
    },
  );

  for (const context of ["fresh", "fork"] as const) {
    nodeIt(`loads the host's built-in change_dir once in a ${context} child`, async (t) => {
      const result = await runChildScenario(t, {
        context,
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "CHANGE_DIR",
      });
      assert.deepEqual(
        result.cwdOwners,
        result.hasBuiltinCwd ? ["builtin:change-working-dir"] : [],
      );
      const call = result.toolResults.find((message) => message.toolName === "change_dir");
      if (result.hasBuiltinCwd) {
        assert.equal(call?.isError, false);
        assert.deepEqual(call.details, { cwd: fs.realpathSync(result.root) });
      } else {
        assert.equal(call, undefined);
      }
    });
    nodeIt(`allows only notes list/read/search in readOnly ${context} children`, async (t) => {
      const result = await runChildScenario(t, {
        context,
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "TRY_NOTES_READONLY",
        readOnly: true,
      });
      const notesResults = result.toolResults.filter((m) => m.toolName === "notes");
      assert.equal(notesResults.length, 6);
      const byId = new Map(notesResults.map((m) => [m.toolCallId, m]));
      assert.equal(byId.get("tc-notes-list")?.isError, false);
      assert.equal(byId.get("tc-notes-read")?.isError, false);
      assert.equal(byId.get("tc-notes-search")?.isError, false);
      assert.equal(byId.get("tc-notes-write")?.isError, true);
      assert.equal(byId.get("tc-notes-append")?.isError, true);
      assert.equal(byId.get("tc-notes-delete")?.isError, true);
      assert.match(JSON.stringify(byId.get("tc-notes-delete")?.content), /readOnly: true.*notes/u);
      assert.match(JSON.stringify(byId.get("tc-notes-write")?.content), /readOnly: true.*notes/u);
      assert.match(JSON.stringify(byId.get("tc-notes-append")?.content), /readOnly: true.*notes/u);
    });
  }

  for (const provider of ["fork-cache-google-generative-ai", "fork-cache-google-vertex"] as const) {
    nodeIt(
      `orders GenerateContent/Vertex tool declarations by API for ${provider} forks`,
      async (t) => {
        const result = await runChildScenario(t, {
          context: "fork",
          provider,
          model: "gemini-4-neon",
          prompt: "TRY_DELEGATE_AND_RUNS",
          askExposureMode: "parent-only",
        });
        const parentRequest = result.parentRequest;
        const firstChild = result.childRequests[0];
        assert.ok(parentRequest !== undefined && firstChild !== undefined);
        const shared = parentRequest.declared.filter((name) => firstChild.declared.includes(name));
        const extras = firstChild.declared.filter((name) => !parentRequest.declared.includes(name));
        assert.ok(shared.includes("ask_question"));
        assert.deepEqual(firstChild.declared, [...shared, ...extras]);
      },
    );
  }

  nodeIt(
    "disposes prepared modelRuntime on missing sessionFile and initialization failure without masking original errors",
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-child-runtime-dispose-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const sdkRoot = fs.realpathSync(packageRoot());
      const sdk = await loadSDK(sdkRoot);
      const missingSessionFile = path.join(root, "missing.jsonl");
      const baseLaunch: Launch = {
        ...usageLaunch(missingSessionFile),
        cwd: root,
        agentDir: root,
        sdk: sdkRoot,
        entry: runtimeEntry(),
        provider: "nonexistent-provider",
        model: "nonexistent-model",
      };
      const hooks = {
        directory: root,
        token: "tok-dispose",
        saved: undefined,
        beforeUserStart: () => undefined,
        started: () => undefined,
        tool: () => undefined,
        stopping: () => false,
      };
      const sessionManager = sdk.SessionManager.inMemory(root);

      // 1) Missing sessionFile disposes the passed PreparedChild even if dispose() rejects.
      const preparedForMissing: PreparedChild = await prepareChildServices(
        sdk,
        baseLaunch,
        undefined,
      );
      let missingDisposeCalls = 0;
      t.mock.method(preparedForMissing.services.modelRuntime, "dispose", () => {
        missingDisposeCalls += 1;
        return Promise.reject(new Error("dispose failure must not mask missing session"));
      });
      const factoryMissing = childRuntime(sdk, baseLaunch, hooks, preparedForMissing);
      await assert.rejects(
        () => factoryMissing({ cwd: root, agentDir: root, sessionManager }),
        /Missing saved native session; refusing to create another\./u,
      );
      assert.equal(missingDisposeCalls, 1);

      // 2) Initialization failure after consuming child (e.g. unavailable saved model) disposes modelRuntime without masking error.
      const existingSessionFile = path.join(root, "existing.jsonl");
      fs.writeFileSync(
        existingSessionFile,
        '{"type":"session","version":3,"id":"s1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/"}\n',
      );
      const launchBadModel: Launch = { ...baseLaunch, sessionFile: existingSessionFile };
      const preparedForBadModel: PreparedChild = await prepareChildServices(
        sdk,
        launchBadModel,
        undefined,
      );
      let initDisposeCalls = 0;
      t.mock.method(preparedForBadModel.services.modelRuntime, "dispose", () => {
        initDisposeCalls += 1;
        return Promise.reject(new Error("dispose failure must not mask model error"));
      });
      const factoryBadModel = childRuntime(sdk, launchBadModel, hooks, preparedForBadModel);
      await assert.rejects(
        () => factoryBadModel({ cwd: root, agentDir: root, sessionManager }),
        /Saved model nonexistent-provider\/nonexistent-model is unavailable/u,
      );
      assert.equal(initDisposeCalls, 1);
    },
  );
});
