import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { backgroundCommands } from "../../src/agent/background-work.ts";
import { childRuntime, type PreparedChild } from "../../src/agent/child-runtime.ts";
import { changeWorkingDirExtension } from "../../src/agent/cwd.ts";
import { RUNNER_IDLE_PARK_MS, type Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { Parking } from "../../src/agent/parking.ts";
import { runDirectory } from "../../src/agent/storage.ts";
import { isParkRequest, PARK } from "../../src/shared/parking.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { writeFixtureExtension } from "./child-runtime-request-provider.ts";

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

export function readToolExposureSetting(settingsManager: object, name: string): unknown {
  const fn: unknown = Reflect.get(settingsManager, "getToolExposure");
  if (typeof fn !== "function") {
    return undefined;
  }
  return Reflect.apply(fn, settingsManager, [name]);
}

export function withChildEnv(owner: string): void {
  process.env["PI_INTERCOM_ROOT_SESSION_ID"] = owner;
  process.env["PI_INTERCOM_PARENT_SESSION_ID"] = owner;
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
}

type FixtureSDK = Awaited<ReturnType<typeof loadSDK>>;
type FixtureRuntime = Awaited<ReturnType<FixtureSDK["createAgentSessionRuntime"]>>;
interface OpenedChild {
  readonly runtime: FixtureRuntime;
  readonly parking: Parking;
  readonly api: ExtensionAPI;
}
export const CHILD_FIXTURE_ID = "child-run-1";

export async function openChildFixture(
  sdk: FixtureSDK,
  launch: Launch,
  base: string,
  waking = false,
  prepared?: PreparedChild,
): Promise<OpenedChild> {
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

export async function parkChildFixture(
  t: TestContext,
  { runtime, parking, api }: OpenedChild,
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
  readonly askExposureMode?: "always-direct" | "parent-only" | undefined;
  readonly reviseParentAsk?: boolean | undefined;
  readonly structuredAsk?: boolean | undefined;
  readonly codemode?: "on" | "only";
  readonly disableToolSearch?: boolean;
  readonly differentProject?: boolean | undefined;
}

function fixtureEnvironment(t: TestContext, options: ScenarioOptions): void {
  const env = { ...process.env };
  delete env["PI_TEST_ASK_EXPOSURE_MODE"];
  delete env["PI_TEST_ASK_STRUCTURED"];
  if (options.askExposureMode !== undefined) {
    env["PI_TEST_ASK_EXPOSURE_MODE"] = options.askExposureMode;
  }
  if (options.structuredAsk === true) {
    env["PI_TEST_ASK_STRUCTURED"] = "1";
  }
  t.mock.property(process, "env", env);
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
  const initial = child;
  t.after(() => initial.runtime.dispose());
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
    const woke = child;
    t.after(() => woke.runtime.dispose());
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

export function writeFixtureSettings(
  root: string,
  agentDir: string,
  sdkRoot: string,
  options: ScenarioOptions,
): { logFile: string; googleApiFile: string } {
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

export function prepareChildFixture(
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

type CapturedRequest = ReturnType<typeof readCapturedRequests>[number];
interface ScenarioResult {
  readonly hostExposes: boolean;
  readonly hasBuiltinCwd: boolean;
  readonly cwdOwners: string[];
  readonly root: string;
  readonly settingsManager: FixtureRuntime["services"]["settingsManager"];
  readonly parentRequest: CapturedRequest | undefined;
  readonly parentRemovalRequest: CapturedRequest | undefined;
  readonly childRequests: CapturedRequest[];
  readonly afterGoogleSwitch: CapturedRequest | undefined;
  readonly toolResults: Extract<
    FixtureRuntime["session"]["messages"][number],
    { role: "toolResult" }
  >[];
}

export async function runChildScenario(
  t: TestContext,
  options: ScenarioOptions,
): Promise<ScenarioResult> {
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
  withChildEnv(launch.owner);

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
