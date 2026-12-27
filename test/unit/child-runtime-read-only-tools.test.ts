import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findPackageJSON, syncBuiltinESMExports } from "node:module";
import { test as nodeTest, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childRuntime, prepareChildServices } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry, type WorkingState } from "../../src/agent/host.ts";
import { EDIT_TOOLS } from "../../src/agent/mutation-input.ts";
import { read } from "../../src/agent/storage.ts";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { usageLaunch } from "../support/agent-launch.ts";

const NATIVE_EDIT_TOOLS = ["edit", "write"] as const;
const EDIT_SCHEMA_TOOLS = ["edit", "write", "apply_patch", "replace_text", "write_files"] as const;
const EXTENSION_EDIT_TOOLS = ["apply_patch", "replace_text", "write_files"] as const;
const SUPPRESSED_FILE = "read-only-suppressed-tools.json";
const suppressedSchema = obj({
  tools: arr(str()),
  inactive: opt(arr(str())),
  inactiveOverrides: opt(arr(str())),
});
const declaredValidator = compile(arr(str()));

type ParkHold = {
  readonly state: WorkingState;
  readonly release: () => Promise<void>;
};

function isParkable(
  session: unknown,
): session is { acquireWorkingSession: (options: object) => Promise<ParkHold> } {
  return (
    typeof session === "object" &&
    session !== null &&
    "acquireWorkingSession" in session &&
    typeof Reflect.get(session, "acquireWorkingSession") === "function"
  );
}

function writeEditorFixtureExtension(
  file: string,
  sdkRoot: string,
  logFile: string,
  defaultActiveFalse: readonly string[] = [],
  extraTools: readonly string[] = [],
): void {
  const aiManifest = findPackageJSON(
    "@earendil-works/pi-ai",
    pathToFileURL(path.join(sdkRoot, "dist/index.js")),
  );
  assert.ok(aiManifest !== undefined, "expected companion pi-ai package");
  const aiEntry = pathToFileURL(path.join(path.dirname(aiManifest), "dist/index.js")).href;
  fs.writeFileSync(
    file,
    `
import fs from "node:fs";
import * as piAi from ${JSON.stringify(aiEntry)};

const { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = piAi;
const optIn = new Set(${JSON.stringify(defaultActiveFalse)});

export default function editorFixture(pi) {
  for (const name of ${JSON.stringify([...EXTENSION_EDIT_TOOLS, ...extraTools])}) {
    pi.registerTool({
      name,
      label: name,
      description: "Edit tool schema fixture for " + name + " " + "x".repeat(400),
      ...(optIn.has(name) ? { defaultActive: false } : {}),
      parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
      execute: async () => ({ content: [{ type: "text", text: name }], details: undefined }),
    });
  }
  const core = createFauxCore({
    provider: "ro-schema-fixture",
    api: "anthropic-messages",
    models: [{ id: "test-model", reasoning: false }],
  });
  core.setResponses(
    Array.from({ length: 8 }, () => (context) => {
      const declared = getCurrentTools(context.messages).map((tool) => tool.name);
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(declared) + "\\n");
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") {
        fs.appendFileSync(${JSON.stringify(`${logFile}.tool-results`)}, JSON.stringify(last.content) + "\\n");
        return fauxAssistantMessage("result observed");
      }
      if (last?.role === "user") {
        const match = /FORCE_READ_ONLY_EDIT_([a-z_]+)/.exec(JSON.stringify(last.content));
        if (match?.[1] !== undefined) {
          return fauxAssistantMessage(
            fauxToolCall(match[1], { path: "src/blocked.ts", content: "nope\\n" }),
          );
        }
      }
      return fauxAssistantMessage("ok");
    }),
  );
  pi.registerProvider(
    createProvider({
      id: "ro-schema-fixture",
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }),
  );
}
`,
  );
}

function readDeclared(logFile: string): string[][] {
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      assertValid(declaredValidator, value);
      return value;
    });
}

function readToolResults(logFile: string): string[] {
  const file = `${logFile}.tool-results`;
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

async function openChild(
  t: TestContext,
  options: {
    readonly readOnly: boolean;
    readonly saved?: WorkingState | undefined;
    readonly root?: string | undefined;
    readonly sessionFile?: string | undefined;
    readonly deactivateBeforeStart?: readonly string[] | undefined;
    readonly defaultActiveFalse?: readonly string[] | undefined;
    readonly extraTools?: readonly string[] | undefined;
    readonly settings?: Record<string, unknown> | undefined;
  },
) {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
  if (options.root === undefined) {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  const extDir = path.join(agentDir, "extensions");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  if (options.settings !== undefined) {
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(options.settings));
  }
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const logFile = path.join(root, "declared.jsonl");
  if (!fs.existsSync(path.join(extDir, "editor-fixture.js"))) {
    writeEditorFixtureExtension(
      path.join(extDir, "editor-fixture.js"),
      sdkRoot,
      logFile,
      options.defaultActiveFalse,
      options.extraTools ?? [],
    );
  }
  const sessionFile = options.sessionFile ?? path.join(root, "child.jsonl");
  if (!fs.existsSync(sessionFile)) {
    const sessionManager = sdk.SessionManager.create(cwd, root);
    const header = sessionManager.getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
  }
  const reopened =
    options.saved !== undefined && sdk.openWorkingSession !== undefined
      ? sdk.openWorkingSession(options.saved)
      : sdk.SessionManager.open(sessionFile);
  const baseLaunch: Launch = {
    ...usageLaunch(sessionFile),
    cwd,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionId: reopened.getSessionId(),
    context: "fresh",
    provider: "ro-schema-fixture",
    model: "test-model",
    thinking: "off",
    trusted: true,
    ...(options.readOnly ? { readOnly: true } : {}),
  };
  let active = baseLaunch;
  let childPi: ExtensionAPI | undefined;
  const runtime = await sdk.createAgentSessionRuntime(
    childRuntime(sdk, baseLaunch, {
      directory: root,
      token: "tok",
      activeLaunch: () => active,
      saved: options.saved,
      started: (pi) => {
        childPi = pi;
      },
      tool: () => undefined,
    }),
    { cwd, agentDir, sessionManager: reopened },
  );
  t.after(() => runtime.dispose());
  if (options.deactivateBeforeStart !== undefined) {
    const drop = new Set(options.deactivateBeforeStart);
    runtime.session.setActiveToolsByName(
      runtime.session.getActiveToolNames().filter((name) => !drop.has(name)),
    );
  }
  await runtime.session.bindExtensions({ mode: "print" });
  assert.ok(childPi !== undefined);
  return {
    root,
    sdk,
    sessionFile,
    session: runtime.session,
    pi: childPi,
    logFile,
    setReadOnly(readOnly: boolean) {
      const { readOnly: _previous, ...rest } = baseLaunch;
      active = readOnly ? { ...rest, readOnly: true } : rest;
    },
  };
}

function syntheticWorkingState(
  sessionFile: string,
  cwd: string,
  agentDir: string,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
): WorkingState {
  const manager = sdk.SessionManager.open(sessionFile);
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  const settings = settingsManager.getGlobalSettings();
  return {
    header: { id: manager.getSessionId() },
    sessionFile,
    leafId: manager.getLeafId(),
    entries: manager.getEntries(),
    settings,
    settingsLayers: { global: settings, project: {} },
  };
}

nodeTest(
  "fresh readOnly child omits edit-extension schemas and hot promotion/demotion toggles them cleanly",
  async (t) => {
    const child = await openChild(t, { readOnly: true });
    await child.session.prompt("turn 1 read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable");
    child.setReadOnly(true);
    await child.session.prompt("turn 3 demoted read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 4 promoted again");

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 4);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turns[0]?.includes(tool), false, `turn 1 (readOnly) must omit ${tool}`);
      assert.equal(turns[1]?.includes(tool), true, `turn 2 (promoted) must restore ${tool}`);
      assert.equal(turns[2]?.includes(tool), false, `turn 3 (demoted) must omit ${tool}`);
      assert.equal(turns[3]?.includes(tool), true, `turn 4 (re-promoted) must restore ${tool}`);
    }
  },
);

nodeTest(
  "repeated writable turns skip marker reads and removal until suppression occurs",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, SUPPRESSED_FILE);
    const readSpy = t.mock.method(fs, "openSync");
    const rmSpy = t.mock.method(fs, "rmSync");
    syncBuiltinESMExports();
    const markerCalls = (calls: readonly { readonly arguments: readonly unknown[] }[]) =>
      calls.filter((call) => String(call.arguments[0]) === marker).length;
    try {
      const child = await openChild(t, { readOnly: false, root });
      assert.equal(
        markerCalls(readSpy.mock.calls),
        1,
        "initial writable reconciliation reads marker once",
      );
      assert.equal(markerCalls(rmSpy.mock.calls), 0, "missing marker is not removed");

      await child.session.prompt("turn 1 writable");
      await child.session.prompt("turn 2 writable");
      assert.equal(markerCalls(readSpy.mock.calls), 1, "ordinary writable turns skip marker reads");
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        0,
        "ordinary writable turns skip marker removals",
      );

      child.setReadOnly(true);
      await child.session.prompt("turn 3 read-only");
      assert.equal(fs.existsSync(marker), true);
      const readsBeforePromotion = markerCalls(readSpy.mock.calls);
      const removalsBeforePromotion = markerCalls(rmSpy.mock.calls);
      child.setReadOnly(false);
      await child.session.prompt("turn 4 promoted writable");
      assert.equal(
        markerCalls(readSpy.mock.calls),
        readsBeforePromotion + 1,
        "promotion reads the marker once",
      );
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        removalsBeforePromotion + 1,
        "promotion removes the existing marker once",
      );
      assert.equal(fs.existsSync(marker), false);

      await child.session.prompt("turn 5 writable after restoration");
      assert.equal(
        markerCalls(readSpy.mock.calls),
        readsBeforePromotion + 1,
        "writable turns after restoration skip marker reads",
      );
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        removalsBeforePromotion + 1,
        "writable turns after restoration skip marker removals",
      );
    } finally {
      readSpy.mock.restore();
      rmSpy.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "guard EDIT_TOOLS additions are suppressed from schemas and restored on promotion",
  async (t) => {
    const guardTool = "probe_edit_tool";
    EDIT_TOOLS.add(guardTool);
    t.after(() => {
      EDIT_TOOLS.delete(guardTool);
    });
    const child = await openChild(t, { readOnly: true, extraTools: [guardTool] });
    await child.session.prompt("turn 1 read-only with added guard edit tool");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: [...EDIT_SCHEMA_TOOLS, guardTool].toSorted(),
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable with added guard edit tool");
    const [turn0, turn1] = readDeclared(child.logFile);
    assert.ok(turn0 !== undefined && turn1 !== undefined);
    assert.equal(turn0.includes(guardTool), false, "read-only must omit added guard edit tool");
    assert.equal(turn1.includes(guardTool), true, "promotion must restore added guard edit tool");
  },
);

nodeTest(
  "forced edit tool calls in readOnly children report the read-only blocked error instead of missing tool",
  async (t) => {
    for (const tool of ["write", "edit", "apply_patch"] as const) {
      const child = await openChild(t, { readOnly: true });
      await child.session.prompt(`FORCE_READ_ONLY_EDIT_${tool}`);
      const results = readToolResults(child.logFile);
      assert.equal(results.length, 1);
      const result = results[0];
      assert.ok(result !== undefined);
      assert.match(result, /read-only.*file-editing tools are disabled/);
      assert.doesNotMatch(result, /not found/);
      assert.equal(fs.existsSync(path.join(child.root, "cwd", "src", "blocked.ts")), false);
    }
  },
);

nodeTest(
  "intentionally deactivated edit tools stay deactivated across writable resumes and readOnly round-trips",
  async (t) => {
    const child = await openChild(t, { readOnly: false });
    child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await child.session.prompt("turn 1 writable with apply_patch deactivated");
    await child.session.prompt("turn 2 writable resume");
    child.setReadOnly(true);
    await child.session.prompt("turn 3 demoted read-only");
    assert.deepEqual(
      read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema),
      { tools: ["edit", "replace_text", "write", "write_files"], inactive: ["apply_patch"] },
      "persisted metadata must record only tools readOnly actually suppressed",
    );
    child.setReadOnly(false);
    await child.session.prompt("turn 4 promoted back writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 4);
    const [turn0, turn1, turn2, turn3] = turns;
    assert.ok(turn0 && turn1 && turn2 && turn3);
    assert.equal(turn0.includes("apply_patch"), false);
    assert.equal(turn0.includes("replace_text"), true);
    assert.equal(turn0.includes("write_files"), true);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "writable resume must not re-add intentionally deactivated apply_patch",
    );
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn2.includes(tool), false, `turn 3 (readOnly) must omit ${tool}`);
    }
    assert.equal(
      turn3.includes("apply_patch"),
      false,
      "readOnly round-trip must preserve prior intentional deactivation of apply_patch",
    );
    assert.equal(turn3.includes("replace_text"), true);
    assert.equal(turn3.includes("write_files"), true);
  },
);

nodeTest(
  "saved-state resume preserves deactivated edit tools when writable and restores only readOnly-suppressed tools",
  async (t) => {
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await first.session.prompt("writable with apply_patch disabled");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    // (a) Saved writable resume keeps apply_patch deactivated.
    let savedWritable: WorkingState;
    if (isParkable(first.session)) {
      const hold = await first.session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        savedWritable = hold.state;
      } finally {
        await hold.release();
      }
    } else {
      savedWritable = syntheticWorkingState(
        first.sessionFile,
        path.join(first.root, "cwd"),
        path.join(first.root, "agent"),
        first.sdk,
      );
    }
    const resumedWritable = await openChild(t, {
      readOnly: false,
      saved: savedWritable,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(first.session) ? {} : { deactivateBeforeStart: ["apply_patch"] }),
    });
    await resumedWritable.session.prompt("resumed writable");

    // (b) Demote to readOnly (suppressing only replace_text and write_files), park, then resume writable.
    resumedWritable.setReadOnly(true);
    await resumedWritable.session.prompt("demoted read-only before park");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    let savedReadOnly: WorkingState;
    if (isParkable(resumedWritable.session)) {
      const hold = await resumedWritable.session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        savedReadOnly = hold.state;
      } finally {
        await hold.release();
      }
    } else {
      savedReadOnly = syntheticWorkingState(
        first.sessionFile,
        path.join(first.root, "cwd"),
        path.join(first.root, "agent"),
        first.sdk,
      );
    }
    const promoted = await openChild(t, {
      readOnly: false,
      saved: savedReadOnly,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(resumedWritable.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await promoted.session.prompt("promoted writable from saved read-only");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 4);
    const [, turn1, turn2, turn3] = turns;
    assert.ok(turn1 && turn2 && turn3);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "saved writable resume keeps apply_patch off",
    );
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn2.includes(tool), false, `readOnly before park must omit ${tool}`);
    }
    assert.equal(
      turn3.includes("apply_patch"),
      false,
      "saved promotion must not re-add apply_patch that was disabled before readOnly",
    );
    assert.equal(turn3.includes("replace_text"), true, "saved promotion must restore replace_text");
    assert.equal(turn3.includes("write_files"), true, "saved promotion must restore write_files");
  },
);

nodeTest(
  "reopening a parked readOnly child as readOnly carries forward suppressed tools until promotion",
  async (t) => {
    const first = await openChild(t, { readOnly: true });
    await first.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    const park = async (child: Awaited<ReturnType<typeof openChild>>) => {
      if (isParkable(child.session)) {
        const hold = await child.session.acquireWorkingSession({
          boundary: "settled",
          entries: "journal",
        });
        try {
          return hold.state;
        } finally {
          await hold.release();
        }
      }
      return syntheticWorkingState(
        child.sessionFile,
        path.join(first.root, "cwd"),
        path.join(first.root, "agent"),
        first.sdk,
      );
    };
    const savedFirst = await park(first);
    const reopenedReadOnly = await openChild(t, {
      readOnly: true,
      saved: savedFirst,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(first.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await reopenedReadOnly.session.prompt("turn 2 reopened read-only");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    const savedSecond = await park(reopenedReadOnly);
    const promoted = await openChild(t, {
      readOnly: false,
      saved: savedSecond,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(reopenedReadOnly.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await promoted.session.prompt("turn 3 promoted writable");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 3);
    const [turn0, turn1, turn2] = turns;
    assert.ok(turn0 && turn1 && turn2);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn0.includes(tool), false);
      assert.equal(turn1.includes(tool), false);
      assert.equal(turn2.includes(tool), true, `reopened readOnly promotion must restore ${tool}`);
    }
  },
);

nodeTest(
  "explicitly activated defaultActive: false edit tools are preserved across readOnly demotion and promotion",
  async (t) => {
    const child = await openChild(t, { readOnly: false, defaultActiveFalse: ["apply_patch"] });
    child.pi.setActiveTools([...new Set([...child.pi.getActiveTools(), "apply_patch"])]);
    await child.session.prompt("turn 1 writable with opt-in apply_patch enabled");
    child.setReadOnly(true);
    await child.session.prompt("turn 2 demoted read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 3 promoted writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 3);
    const [turn0, turn1, turn2] = turns;
    assert.ok(turn0 && turn1 && turn2);
    assert.equal(turn0.includes("apply_patch"), true);
    assert.equal(turn1.includes("apply_patch"), false);
    assert.equal(turn2.includes("apply_patch"), true, "opt-in apply_patch must be restored");
  },
);

nodeTest(
  "failed promotion preserves the persisted suppression file so retry restores suppressed tools",
  async (t) => {
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    first.setReadOnly(true);
    await first.session.prompt("demoted read-only before failed promotion");
    const suppressedFile = path.join(first.root, SUPPRESSED_FILE);
    assert.deepEqual(read(suppressedFile, suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    const session = first.session;
    let saved: WorkingState;
    if (isParkable(session)) {
      const hold = await session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        saved = hold.state;
      } finally {
        await hold.release();
      }
    } else {
      saved = syntheticWorkingState(
        first.sessionFile,
        path.join(first.root, "cwd"),
        path.join(first.root, "agent"),
        first.sdk,
      );
    }

    const cwd = path.join(first.root, "cwd");
    const agentDir = path.join(first.root, "agent");
    const sdk = first.sdk;
    const sdkRoot = packageRoot();
    const reopened =
      sdk.openWorkingSession !== undefined
        ? sdk.openWorkingSession(saved)
        : sdk.SessionManager.open(first.sessionFile);
    const launch: Launch = {
      ...usageLaunch(first.sessionFile),
      cwd,
      agentDir,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const prepared = await prepareChildServices(sdk, launch, saved);
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        launch,
        {
          directory: first.root,
          token: "retry",
          activeLaunch: () => launch,
          saved,
          started: () => undefined,
          tool: () => undefined,
        },
        prepared,
      ),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    runtime.session.setActiveToolsByName(
      runtime.session
        .getActiveToolNames()
        .filter((name) => !EDIT_SCHEMA_TOOLS.some((edit) => edit === name)),
    );
    const extensionRuntime = prepared.services.resourceLoader.getExtensions().runtime;
    const failApply = t.mock.method(extensionRuntime, "setActiveTools", () => {
      throw new Error("simulated crash applying restored tools");
    });
    const errors: unknown[] = [];
    await runtime.session.bindExtensions({
      mode: "print",
      onError: (event) => {
        errors.push(event.error);
      },
    });
    failApply.mock.restore();
    assert.equal(failApply.mock.callCount(), 1);
    assert.ok(
      errors.some((error) => String(error).includes("simulated crash applying restored tools")),
      "expected simulated failure while applying restored tools",
    );
    assert.deepEqual(
      read(suppressedFile, suppressedSchema),
      { tools: ["edit", "replace_text", "write", "write_files"], inactive: ["apply_patch"] },
      "suppression file must survive a failed promotion for retry",
    );

    const retry = await openChild(t, {
      readOnly: false,
      saved,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(first.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await retry.session.prompt("retried promotion writable");
    assert.equal(fs.existsSync(suppressedFile), false);
    const turns = readDeclared(first.logFile);
    const last = turns.at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.includes("apply_patch"), false);
    assert.equal(last.includes("replace_text"), true);
    assert.equal(last.includes("write_files"), true);
  },
);

nodeTest(
  "hot promotion apply failure preserves suppression metadata and in-memory state for retry",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFile = path.join(root, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile, [
      "write_files",
    ]);
    const sessionFile = path.join(root, "child.jsonl");
    const sessionManager = sdk.SessionManager.create(cwd, root);
    const header = sessionManager.getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    const reopened = sdk.SessionManager.open(sessionFile);
    const baseLaunch: Launch = {
      ...usageLaunch(sessionFile),
      cwd,
      agentDir,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let active = baseLaunch;
    let childPi: ExtensionAPI | undefined;
    const prepared = await prepareChildServices(sdk, baseLaunch, undefined);
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunch,
        {
          directory: root,
          token: "hot-retry",
          activeLaunch: () => active,
          saved: undefined,
          started: (pi) => {
            childPi = pi;
          },
          tool: () => undefined,
        },
        prepared,
      ),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    const extensionRuntime = prepared.services.resourceLoader.getExtensions().runtime;
    const realSetActiveTools = extensionRuntime.setActiveTools.bind(extensionRuntime);
    let failNext = false;
    let failedCalls = 0;
    const spy = t.mock.method(extensionRuntime, "setActiveTools", (toolNames: string[]) => {
      if (failNext) {
        failedCalls += 1;
        throw new Error("simulated hot promotion apply failure");
      }
      realSetActiveTools(toolNames);
    });
    const errors: unknown[] = [];
    await runtime.session.bindExtensions({
      mode: "print",
      onError: (event) => {
        errors.push(event.error);
      },
    });
    assert.ok(childPi !== undefined);
    // Activate opt-in write_files (refreshTools won't re-add it on promotion, so setActiveTools must)
    // and deactivate apply_patch (so retry proves in-memory toDeactivate also survived).
    childPi.setActiveTools([
      ...childPi.getActiveTools().filter((name) => name !== "apply_patch"),
      "write_files",
    ]);
    active = { ...baseLaunch, readOnly: true };
    await runtime.session.prompt("demoted read-only");
    const suppressedFile = path.join(root, SUPPRESSED_FILE);
    assert.deepEqual(read(suppressedFile, suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    const readOnlyDeclared = readDeclared(logFile).at(-1);
    assert.ok(readOnlyDeclared !== undefined);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(readOnlyDeclared.includes(tool), false);
    }

    active = baseLaunch;
    failNext = true;
    let promptError: unknown;
    try {
      await runtime.session.prompt("hot promote attempt 1");
    } catch (error) {
      promptError = error;
    } finally {
      failNext = false;
      spy.mock.restore();
    }
    assert.equal(failedCalls, 1);
    assert.ok(
      promptError !== undefined ||
        errors.some((error) => String(error).includes("simulated hot promotion apply failure")),
      "expected simulated failure during hot promotion apply",
    );
    assert.deepEqual(
      read(suppressedFile, suppressedSchema),
      { tools: ["edit", "replace_text", "write", "write_files"], inactive: ["apply_patch"] },
      "suppression file must survive a failed hot promotion",
    );

    // Re-enable apply_patch before retry so the test also proves in-memory toDeactivate survived.
    childPi.setActiveTools([...childPi.getActiveTools(), "apply_patch"]);
    await runtime.session.prompt("hot promote retry");
    assert.equal(fs.existsSync(suppressedFile), false);
    const retried = readDeclared(logFile).at(-1);
    assert.ok(retried !== undefined);
    assert.equal(retried.includes("apply_patch"), false);
    assert.equal(retried.includes("replace_text"), true);
    assert.equal(retried.includes("write_files"), true);
  },
);

nodeTest(
  "fresh readOnly child respects configured defaultTools (-apply_patch and +write_files) across promotion",
  async (t) => {
    const child = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["-apply_patch", "+write_files"] },
    });
    await child.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 2);
    const [turn0, turn1] = turns;
    assert.ok(turn0 && turn1);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn0.includes(tool), false, `readOnly must omit ${tool}`);
    }
    assert.equal(turn1.includes("apply_patch"), false, "-apply_patch must stay inactive");
    assert.equal(turn1.includes("write_files"), true, "+write_files must be restored");
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
  },
);

nodeTest(
  "journal-only reopen without workingSession keeps explicitly disabled tools disabled across demotion and promotion",
  async (t) => {
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await first.session.prompt("turn 1 writable with apply_patch disabled");

    const demoted = await openChild(t, {
      readOnly: true,
      root: first.root,
      sessionFile: first.sessionFile,
    });
    await demoted.session.prompt("turn 2 journal-only read-only reopen");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });

    const promoted = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
    });
    await promoted.session.prompt("turn 3 journal-only writable promotion");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 3);
    const [, turn1, turn2] = turns;
    assert.ok(turn1 && turn2);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn1.includes(tool), false, `readOnly reopen must omit ${tool}`);
    }
    assert.equal(
      turn2.includes("apply_patch"),
      false,
      "journal-only promotion must keep apply_patch disabled",
    );
    assert.equal(turn2.includes("edit"), true);
    assert.equal(turn2.includes("write"), true);
    assert.equal(turn2.includes("replace_text"), true);
    assert.equal(turn2.includes("write_files"), true);
  },
);

nodeTest(
  "configured deferred and codemode exposures on Fitch Pi are never activated directly on promotion",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }
    const child = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: { replace_text: "deferred", write_files: "codemode" },
      },
    });
    await child.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "write"],
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 2);
    const [turn0, turn1] = turns;
    assert.ok(turn0 && turn1);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn0.includes(tool), false, `readOnly must omit ${tool}`);
    }
    assert.equal(turn1.includes("apply_patch"), true);
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
    assert.equal(
      turn1.includes("replace_text"),
      false,
      "deferred tool must not be declared directly",
    );
    assert.equal(
      turn1.includes("write_files"),
      false,
      "codemode tool must not be declared directly",
    );
  },
);

nodeTest(
  "promotion does not restore a persisted suppressed tool that defaultTools now disables",
  async (t) => {
    const first = await openChild(t, { readOnly: true });
    await first.session.prompt("turn 1 read-only before settings update");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });

    const promoted = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
      settings: { defaultTools: ["-apply_patch"] },
    });
    await promoted.session.prompt("turn 2 promoted after -apply_patch configured");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 2);
    const [, turn1] = turns;
    assert.ok(turn1 !== undefined);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "-apply_patch must override persisted tools",
    );
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
  },
);

nodeTest(
  "hot promotion filters result.toActivate against -apply_patch and reopen respects +apply_patch over persisted inactive",
  async (t) => {
    // Case A: apply_patch was active when suppressed, then defaultTools changes to ["-apply_patch"]
    // before hot promotion; apply_patch must not be activated.
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
    t.after(() => fs.rmSync(rootA, { recursive: true, force: true }));
    const cwdA = path.join(rootA, "cwd");
    const agentDirA = path.join(rootA, "agent");
    const extDirA = path.join(agentDirA, "extensions");
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(extDirA, { recursive: true });
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFileA = path.join(rootA, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirA, "editor-fixture.js"), sdkRoot, logFileA);
    const sessionFileA = path.join(rootA, "child.jsonl");
    const headerA = sdk.SessionManager.create(cwdA, rootA).getHeader();
    assert.ok(headerA !== null);
    fs.writeFileSync(sessionFileA, `${JSON.stringify(headerA)}\n`, "utf8");
    const reopenedA = sdk.SessionManager.open(sessionFileA);
    const baseLaunchA: Launch = {
      ...usageLaunch(sessionFileA),
      cwd: cwdA,
      agentDir: agentDirA,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedA.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeA: Launch = { ...baseLaunchA, readOnly: true };
    const preparedA = await prepareChildServices(sdk, baseLaunchA, undefined);
    const runtimeA = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchA,
        {
          directory: rootA,
          token: "case-a",
          activeLaunch: () => activeA,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedA,
      ),
      { cwd: cwdA, agentDir: agentDirA, sessionManager: reopenedA },
    );
    t.after(() => runtimeA.dispose());
    await runtimeA.session.bindExtensions({ mode: "print" });
    await runtimeA.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(rootA, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    // Explicitly remove apply_patch via defaultTools before hot promotion.
    preparedA.services.settingsManager.applyOverrides({ defaultTools: ["-apply_patch"] });
    activeA = baseLaunchA;
    await runtimeA.session.prompt("turn 2 hot promoted after -apply_patch");
    const turnsA = readDeclared(logFileA);
    assert.equal(turnsA.length, 2);
    const [turnA0, turnA1] = turnsA;
    assert.ok(turnA0 !== undefined && turnA1 !== undefined);
    assert.equal(turnA0.includes("apply_patch"), false);
    assert.equal(
      turnA1.includes("apply_patch"),
      false,
      "hot promotion must not activate apply_patch when defaultTools now contains -apply_patch",
    );
    assert.equal(turnA1.includes("edit"), true);
    assert.equal(turnA1.includes("write"), true);
    assert.equal(turnA1.includes("replace_text"), true);
    assert.equal(turnA1.includes("write_files"), true);

    // Case B: apply_patch was inactive when parked (persisted inactive entry), then on writable
    // reopen settings.defaultTools explicitly opts it in via ["+apply_patch"]; ensure
    // finishReadOnlyRestore does not add apply_patch to toDeactivate and remove it.
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    first.setReadOnly(true);
    await first.session.prompt("turn 1 demoted with apply_patch inactive");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    let saved: WorkingState | undefined;
    if (isParkable(first.session)) {
      const hold = await first.session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        saved = hold.state;
      } finally {
        await hold.release();
      }
    }
    const cwdB = path.join(first.root, "cwd");
    const agentDirB = path.join(first.root, "agent");
    fs.writeFileSync(
      path.join(agentDirB, "settings.json"),
      JSON.stringify({ defaultTools: ["+apply_patch"] }),
    );
    const reopenedB =
      saved !== undefined && sdk.openWorkingSession !== undefined
        ? sdk.openWorkingSession(saved)
        : sdk.SessionManager.open(first.sessionFile);
    const launchB: Launch = {
      ...usageLaunch(first.sessionFile),
      cwd: cwdB,
      agentDir: agentDirB,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedB.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const preparedB = await prepareChildServices(sdk, launchB, saved);
    const runtimeB = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        launchB,
        {
          directory: first.root,
          token: "case-b",
          activeLaunch: () => launchB,
          saved,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedB,
      ),
      { cwd: cwdB, agentDir: agentDirB, sessionManager: reopenedB },
    );
    t.after(() => runtimeB.dispose());
    // Apply after createAgentSessionRuntime because Fitch Pi workingSession restores saved.settings during session creation.
    if (saved !== undefined) {
      preparedB.services.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
    }
    // Do not pre-activate apply_patch manually: reopen with +apply_patch must activate it directly
    // even when apply_patch was persisted in inactive and absent from the restored active set.
    await runtimeB.session.bindExtensions({ mode: "print" });
    await runtimeB.session.prompt("turn 2 reopened writable with +apply_patch");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);
    const turnsB = readDeclared(first.logFile);
    assert.equal(turnsB.length, 2);
    const [turnB0, turnB1] = turnsB;
    assert.ok(turnB0 !== undefined && turnB1 !== undefined);
    assert.equal(turnB0.includes("apply_patch"), false);
    assert.equal(
      turnB1.includes("apply_patch"),
      true,
      "reopen with +apply_patch must activate apply_patch even when persisted inactive",
    );
  },
);

nodeTest(
  "manually disabled default-active apply_patch honors later +apply_patch consistently on hot promotion and restart",
  async (t) => {
    const demoteWithApplyPatchDisabled = async (
      label: string,
    ): Promise<Awaited<ReturnType<typeof openChild>>> => {
      const child = await openChild(t, { readOnly: false });
      child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "apply_patch"));
      await child.session.prompt(`${label} turn 1 writable with apply_patch manually disabled`);
      child.setReadOnly(true);
      await child.session.prompt(`${label} turn 2 demoted read-only`);
      assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
        tools: ["edit", "replace_text", "write", "write_files"],
        inactive: ["apply_patch"],
      });
      return child;
    };

    const hot = await demoteWithApplyPatchDisabled("hot");
    hot.session.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
    hot.setReadOnly(false);
    await hot.session.prompt("hot turn 3 promoted writable with +apply_patch");
    const [hot0, hot1, hot2] = readDeclared(hot.logFile);
    assert.ok(hot0 !== undefined && hot1 !== undefined && hot2 !== undefined);
    assert.equal(hot0.includes("apply_patch"), false);
    assert.equal(hot1.includes("apply_patch"), false);
    assert.equal(
      hot2.includes("apply_patch"),
      true,
      "hot promotion with +apply_patch must activate manually disabled apply_patch",
    );

    const first = await demoteWithApplyPatchDisabled("cold");
    const cold = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
      settings: { defaultTools: ["+apply_patch"] },
    });
    await cold.session.prompt("cold turn 3 reopened writable with +apply_patch");
    const coldFinal = readDeclared(first.logFile).at(-1);
    assert.ok(coldFinal !== undefined);
    assert.equal(
      coldFinal.includes("apply_patch"),
      true,
      "cold reopen with +apply_patch must activate manually disabled apply_patch",
    );
  },
);

nodeTest(
  "empty and malformed defaultTools keep built-in editors off while preserving extension editors",
  async (t) => {
    const cases: readonly unknown[] = [[], "read,bash", [null]];
    for (const value of cases) {
      const child = await openChild(t, {
        readOnly: true,
        settings: { defaultTools: value },
      });
      await child.session.prompt(`turn 1 read-only with defaultTools ${JSON.stringify(value)}`);
      child.setReadOnly(false);
      await child.session.prompt(`turn 2 promoted with defaultTools ${JSON.stringify(value)}`);
      const [t0, t1] = readDeclared(child.logFile);
      assert.ok(t0 !== undefined && t1 !== undefined);
      for (const tool of EDIT_SCHEMA_TOOLS) {
        assert.equal(t0.includes(tool), false, `read-only must omit ${tool}`);
      }
      for (const tool of NATIVE_EDIT_TOOLS) {
        assert.equal(
          t1.includes(tool),
          false,
          `defaultTools ${JSON.stringify(value)} must keep built-in ${tool} off on promotion`,
        );
      }
      for (const tool of EXTENSION_EDIT_TOOLS) {
        assert.equal(
          t1.includes(tool),
          true,
          `defaultTools ${JSON.stringify(value)} must preserve extension ${tool} on promotion`,
        );
      }
    }
  },
);

nodeTest(
  "writable and fork launches skip sessionManager.getEntries and read-only fresh defers images",
  async (t) => {
    const cases = [
      { context: "fresh" as const, readOnly: false, expectDeferred: false },
      { context: "fork" as const, readOnly: false, expectDeferred: false },
      { context: "fork" as const, readOnly: true, expectDeferred: false },
      { context: "fresh" as const, readOnly: true, expectDeferred: true },
    ];
    for (const { context, readOnly, expectDeferred } of cases) {
      const label = `${context}-${readOnly ? "ro" : "rw"}`;
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-no-entries-${label}-`));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const cwd = path.join(root, "cwd");
      const agentDir = path.join(root, "agent");
      const extDir = path.join(agentDir, "extensions");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(extDir, { recursive: true });
      const sdkRoot = packageRoot();
      const sdk = await loadSDK(sdkRoot);
      const logFile = path.join(root, "declared.jsonl");
      writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile);
      const sessionFile = path.join(root, "child.jsonl");
      const manager = sdk.SessionManager.create(cwd, root);
      const header = manager.getHeader();
      assert.ok(header !== null);
      fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
      const reopened = sdk.SessionManager.open(sessionFile);
      const originalGetEntries = reopened.getEntries.bind(reopened);
      const getEntriesArgs: unknown[][] = [];
      Reflect.set(reopened, "getEntries", (...args: unknown[]): unknown => {
        getEntriesArgs.push(args);
        const entries: unknown = Reflect.apply(originalGetEntries, reopened, args);
        return entries;
      });
      const originalCreateFromServices = sdk.createAgentSessionFromServices;
      let callsBeforeSession: unknown[][] = [];
      const runtime = await sdk.createAgentSessionRuntime(
        async (params) => {
          const patchedSdk = {
            ...sdk,
            createAgentSessionFromServices: async (
              options: Parameters<typeof originalCreateFromServices>[0],
            ) => {
              callsBeforeSession = [...getEntriesArgs];
              return await originalCreateFromServices(options);
            },
          };
          const inner = childRuntime(
            patchedSdk,
            {
              ...usageLaunch(sessionFile),
              cwd,
              agentDir,
              sdk: sdkRoot,
              entry: runtimeEntry(),
              sessionId: reopened.getSessionId(),
              context,
              readOnly,
              provider: "ro-schema-fixture",
              model: "test-model",
              thinking: "off",
              trusted: true,
            },
            {
              directory: root,
              token: `tok-${label}`,
              saved: undefined,
              started: () => undefined,
              tool: () => undefined,
            },
          );
          return await inner(params);
        },
        { cwd, agentDir, sessionManager: reopened },
      );
      t.after(() => runtime.dispose());
      if (expectDeferred) {
        assert.ok(
          callsBeforeSession.length > 0 &&
            callsBeforeSession.every(
              (args) =>
                typeof args[0] === "object" &&
                args[0] !== null &&
                "images" in args[0] &&
                args[0].images === "defer",
            ),
          `${label} must call getEntries({ images: "defer" }), got ${JSON.stringify(callsBeforeSession)}`,
        );
      } else {
        assert.equal(
          callsBeforeSession.length,
          0,
          `${label} must not call getEntries() before createAgentSessionFromServices`,
        );
      }
    }
  },
);

async function searchToolText(
  session: Awaited<ReturnType<typeof openChild>>["session"],
  id: string,
  query: string,
): Promise<string> {
  const toolSearch = session.agent.state.tools.find((tool) => tool.name === "tool_search");
  assert.ok(toolSearch !== undefined, "expected tool_search active");
  const result = await toolSearch.execute(id, { query });
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

nodeTest(
  "deferred native editors stay hidden from tool_search while read-only and loaded deferred tools survive hot demote/promote",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }

    // (a) Fresh read-only child with deferred native and extension editors cannot discover them via tool_search.
    const fresh = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: {
          edit: "deferred",
          write: "deferred",
          replace_text: "deferred",
          write_files: "codemode",
        },
      },
    });
    await fresh.session.prompt("turn 1 read-only");
    for (const toolName of ["edit", "write", "replace_text", "write_files", "apply_patch"]) {
      const info = fresh.pi.getAllTools().find((tool) => tool.name === toolName);
      assert.equal(info?.exposure, "hidden", `${toolName} must be hidden while read-only`);
    }
    for (const query of ["edit", "write", "replace_text", "write_files"]) {
      const textContent = await searchToolText(fresh.session, `ro-${query}`, query);
      assert.ok(
        textContent === "No matching tools found." ||
          textContent.includes("is not available in this session; tool_search cannot load it."),
        `tool_search(${query}) must not discover read-only hidden editors; got ${textContent}`,
      );
      assert.equal(
        fresh.pi.getActiveTools().includes(query),
        false,
        `tool_search(${query}) must not activate read-only hidden editor`,
      );
    }
    fresh.setReadOnly(false);
    await fresh.session.prompt("turn 2 promoted writable");
    const freshTurns = readDeclared(fresh.logFile);
    assert.equal(freshTurns.length, 2);
    for (const toolName of ["edit", "write", "replace_text", "write_files"]) {
      assert.equal(freshTurns[0]?.includes(toolName), false);
      assert.equal(
        freshTurns[1]?.includes(toolName),
        false,
        `unloaded ${toolName} must stay unloaded after promotion`,
      );
    }
    assert.equal(
      fresh.pi.getAllTools().find((tool) => tool.name === "write")?.exposure,
      "deferred",
    );
    const foundWriteText = await searchToolText(fresh.session, "rw-write", "write");
    assert.equal(
      foundWriteText.includes("write"),
      true,
      `tool_search(write) must rediscover write after promotion; got ${foundWriteText}`,
    );

    // (b) Already-loaded deferred native and extension editors survive hot demote -> promote.
    const roundTrip = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: {
          write: "deferred",
          replace_text: "deferred",
          write_files: "codemode",
        },
      },
    });
    const beforeActive = roundTrip.pi.getActiveTools();
    roundTrip.pi.setActiveTools([...new Set([...beforeActive, "write", "replace_text"])]);
    await roundTrip.session.prompt("turn 1 writable with loaded deferred tools");
    roundTrip.setReadOnly(true);
    await roundTrip.session.prompt("turn 2 hot demoted read-only");
    const suppressed = read(path.join(roundTrip.root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(suppressed !== undefined);
    assert.equal(suppressed.tools.includes("write"), true);
    assert.equal(suppressed.tools.includes("replace_text"), true);
    assert.equal(suppressed.tools.includes("write_files"), false);
    roundTrip.setReadOnly(false);
    await roundTrip.session.prompt("turn 3 hot promoted writable");
    const [turn0, turn1, turn2] = readDeclared(roundTrip.logFile);
    assert.ok(turn0 !== undefined && turn1 !== undefined && turn2 !== undefined);
    assert.equal(turn0.includes("write"), true);
    assert.equal(turn0.includes("replace_text"), true);
    assert.equal(turn1.includes("write"), false);
    assert.equal(turn1.includes("replace_text"), false);
    assert.equal(
      turn2.includes("write"),
      true,
      "loaded deferred native tool write must be restored after hot promotion",
    );
    assert.equal(
      turn2.includes("replace_text"),
      true,
      "loaded deferred extension tool replace_text must be restored after hot promotion",
    );
    assert.equal(
      turn2.includes("write_files"),
      false,
      "unloaded codemode tool write_files must remain unloaded after hot promotion",
    );
  },
);

nodeTest(
  "hot promotion keeps deactivated native edit off unless +edit overrides it, and honors -edit/-write settings overrides",
  async (t) => {
    // Case A: intentionally deactivated native edit stays deactivated after unshadowing on hot promotion.
    const child = await openChild(t, { readOnly: false });
    child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "edit"));
    await child.session.prompt("turn 1 writable with edit disabled");
    child.setReadOnly(true);
    await child.session.prompt("turn 2 hot demoted read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 3 hot promoted writable");
    const [turn0, turn1, turn2] = readDeclared(child.logFile);
    assert.ok(turn0 !== undefined && turn1 !== undefined && turn2 !== undefined);
    assert.equal(turn0.includes("edit"), false);
    assert.equal(turn0.includes("write"), true);
    assert.equal(turn1.includes("edit"), false);
    assert.equal(turn1.includes("write"), false);
    assert.equal(
      turn2.includes("edit"),
      false,
      "intentionally deactivated edit must stay off after hot promotion",
    );
    assert.equal(turn2.includes("write"), true);

    // Case B: changing defaultTools to ["-edit", "-write"] before hot promotion suppresses both on unshadow.
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-neg-native-"));
    t.after(() => fs.rmSync(rootB, { recursive: true, force: true }));
    const cwdB = path.join(rootB, "cwd");
    const agentDirB = path.join(rootB, "agent");
    const extDirB = path.join(agentDirB, "extensions");
    fs.mkdirSync(cwdB, { recursive: true });
    fs.mkdirSync(extDirB, { recursive: true });
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFileB = path.join(rootB, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirB, "editor-fixture.js"), sdkRoot, logFileB);
    const sessionFileB = path.join(rootB, "child.jsonl");
    const headerB = sdk.SessionManager.create(cwdB, rootB).getHeader();
    assert.ok(headerB !== null);
    fs.writeFileSync(sessionFileB, `${JSON.stringify(headerB)}\n`, "utf8");
    const reopenedB = sdk.SessionManager.open(sessionFileB);
    const baseLaunchB: Launch = {
      ...usageLaunch(sessionFileB),
      cwd: cwdB,
      agentDir: agentDirB,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedB.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeB: Launch = { ...baseLaunchB, readOnly: true };
    const preparedB = await prepareChildServices(sdk, baseLaunchB, undefined);
    const runtimeB = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchB,
        {
          directory: rootB,
          token: "neg-native",
          activeLaunch: () => activeB,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedB,
      ),
      { cwd: cwdB, agentDir: agentDirB, sessionManager: reopenedB },
    );
    t.after(() => runtimeB.dispose());
    await runtimeB.session.bindExtensions({ mode: "print" });
    await runtimeB.session.prompt("turn 1 read-only");
    preparedB.services.settingsManager.applyOverrides({ defaultTools: ["-edit", "-write"] });
    activeB = baseLaunchB;
    await runtimeB.session.prompt("turn 2 hot promoted with -edit -write");
    const [b0, b1] = readDeclared(logFileB);
    assert.ok(b0 !== undefined && b1 !== undefined);
    assert.equal(b0.includes("edit"), false);
    assert.equal(b0.includes("write"), false);
    assert.equal(b1.includes("edit"), false, "-edit must stay off after hot promotion");
    assert.equal(b1.includes("write"), false, "-write must stay off after hot promotion");
    assert.equal(b1.includes("replace_text"), true);

    // Case C: explicit +edit added while read-only activates edit disabled before hot demotion.
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-keep-off-"));
    t.after(() => fs.rmSync(rootC, { recursive: true, force: true }));
    const cwdC = path.join(rootC, "cwd");
    const agentDirC = path.join(rootC, "agent");
    const extDirC = path.join(agentDirC, "extensions");
    fs.mkdirSync(cwdC, { recursive: true });
    fs.mkdirSync(extDirC, { recursive: true });
    const logFileC = path.join(rootC, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirC, "editor-fixture.js"), sdkRoot, logFileC);
    const sessionFileC = path.join(rootC, "child.jsonl");
    const headerC = sdk.SessionManager.create(cwdC, rootC).getHeader();
    assert.ok(headerC !== null);
    fs.writeFileSync(sessionFileC, `${JSON.stringify(headerC)}\n`, "utf8");
    const reopenedC = sdk.SessionManager.open(sessionFileC);
    const baseLaunchC: Launch = {
      ...usageLaunch(sessionFileC),
      cwd: cwdC,
      agentDir: agentDirC,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedC.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeC: Launch = baseLaunchC;
    let piC: ExtensionAPI | undefined;
    const preparedC = await prepareChildServices(sdk, baseLaunchC, undefined);
    const runtimeC = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchC,
        {
          directory: rootC,
          token: "keep-off",
          activeLaunch: () => activeC,
          saved: undefined,
          started: (pi) => {
            piC = pi;
          },
          tool: () => undefined,
        },
        preparedC,
      ),
      { cwd: cwdC, agentDir: agentDirC, sessionManager: reopenedC },
    );
    t.after(() => runtimeC.dispose());
    await runtimeC.session.bindExtensions({ mode: "print" });
    assert.ok(piC !== undefined);
    piC.setActiveTools(piC.getActiveTools().filter((name) => name !== "edit"));
    await runtimeC.session.prompt("turn 1 writable with edit disabled");
    activeC = { ...baseLaunchC, readOnly: true };
    await runtimeC.session.prompt("turn 2 hot demoted read-only");
    preparedC.services.settingsManager.applyOverrides({ defaultTools: ["+edit"] });
    activeC = baseLaunchC;
    await runtimeC.session.prompt("turn 3 hot promoted after +edit added");
    const [c0, c1, c2] = readDeclared(logFileC);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("edit"), false);
    assert.equal(c1.includes("edit"), false);
    assert.equal(
      c2.includes("edit"),
      true,
      "hot promotion with +edit must activate manually disabled edit",
    );
    assert.equal(c2.includes("write"), true);

    const coldC = await openChild(t, {
      readOnly: false,
      root: rootC,
      sessionFile: sessionFileC,
      settings: { defaultTools: ["+edit"] },
    });
    await coldC.session.prompt("turn 4 cold reopened writable with +edit");
    const c3 = readDeclared(logFileC).at(-1);
    assert.ok(c3 !== undefined);
    assert.equal(c3.includes("edit"), true, "cold reopen with +edit must activate edit");
    assert.equal(c3.includes("write"), true);
  },
);

nodeTest(
  "global empty defaultTools with project modifier-only override and explicit +write deferred survive promotion on Fitch Pi",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure or layered empty defaultTools");
      return;
    }

    // Item 2: global defaultTools: [] + project defaultTools: ["+tool_search"] must not reactivate editors.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-layered-empty-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const projectPi = path.join(cwd, ".pi");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(projectPi, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultTools: [] }));
    fs.writeFileSync(
      path.join(projectPi, "settings.json"),
      JSON.stringify({ defaultTools: ["+tool_search"] }),
    );
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFile = path.join(root, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile);
    const sessionFile = path.join(root, "child.jsonl");
    const header = sdk.SessionManager.create(cwd, root).getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    const reopened = sdk.SessionManager.open(sessionFile);
    const baseLaunch: Launch = {
      ...usageLaunch(sessionFile),
      cwd,
      agentDir,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let active: Launch = { ...baseLaunch, readOnly: true };
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(sdk, baseLaunch, {
        directory: root,
        token: "layered-empty",
        activeLaunch: () => active,
        saved: undefined,
        started: () => undefined,
        tool: () => undefined,
      }),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    await runtime.session.bindExtensions({ mode: "print" });
    await runtime.session.prompt("turn 1 read-only");
    active = baseLaunch;
    await runtime.session.prompt("turn 2 promoted writable");
    const [t0, t1] = readDeclared(logFile);
    assert.ok(t0 !== undefined && t1 !== undefined);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(t0.includes(tool), false);
    }
    for (const tool of NATIVE_EDIT_TOOLS) {
      assert.equal(
        t1.includes(tool),
        false,
        `global [] + project [+tool_search] must keep built-in ${tool} off on promotion`,
      );
    }
    for (const tool of EXTENSION_EDIT_TOOLS) {
      assert.equal(
        t1.includes(tool),
        true,
        `global [] + project [+tool_search] must preserve extension ${tool} on promotion`,
      );
    }

    // Item 3: explicit +write with toolExposure.write: "deferred" survives fresh read-only -> promote.
    const explicit = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    await explicit.session.prompt("turn 1 read-only with +write deferred");
    explicit.setReadOnly(false);
    await explicit.session.prompt("turn 2 promoted with +write deferred");
    const [e0, e1] = readDeclared(explicit.logFile);
    assert.ok(e0 !== undefined && e1 !== undefined);
    assert.equal(e0.includes("write"), false);
    assert.equal(
      e1.includes("write"),
      true,
      "explicit defaultTools +write with deferred exposure must be restored on promotion",
    );

    // Explicitly deactivated +write with deferred exposure stays off across hot demote -> promote.
    const deactivated = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    deactivated.pi.setActiveTools(
      deactivated.pi.getActiveTools().filter((name) => name !== "write"),
    );
    await deactivated.session.prompt("turn 1 writable with +write deferred deactivated");
    deactivated.setReadOnly(true);
    await deactivated.session.prompt("turn 2 hot demoted read-only");
    const deactivatedMeta = read(path.join(deactivated.root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(deactivatedMeta !== undefined);
    assert.equal(deactivatedMeta.tools.includes("write"), false);
    assert.equal(deactivatedMeta.inactive?.includes("write"), true);
    assert.equal(deactivatedMeta.inactiveOverrides?.includes("write"), true);
    deactivated.setReadOnly(false);
    await deactivated.session.prompt("turn 3 hot promoted writable");
    const [d0, d1, d2] = readDeclared(deactivated.logFile);
    assert.ok(d0 !== undefined && d1 !== undefined && d2 !== undefined);
    assert.equal(d0.includes("write"), false);
    assert.equal(d1.includes("write"), false);
    assert.equal(
      d2.includes("write"),
      false,
      "explicitly deactivated +write deferred must stay off after hot promotion",
    );

    // Cold reopen after parking while read-only with unchanged +write deferred settings must keep write off.
    const coldFirst = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    coldFirst.pi.setActiveTools(coldFirst.pi.getActiveTools().filter((name) => name !== "write"));
    await coldFirst.session.prompt("turn 1 writable with +write deferred deactivated");
    coldFirst.setReadOnly(true);
    await coldFirst.session.prompt("turn 2 hot demoted read-only");
    const coldSession = coldFirst.session;
    assert.ok(isParkable(coldSession));
    const hold = await coldSession.acquireWorkingSession({
      boundary: "settled",
      entries: "journal",
    });
    const parkedCold = hold.state;
    await hold.release();
    const reopenedCold = await openChild(t, {
      readOnly: false,
      saved: parkedCold,
      root: coldFirst.root,
      sessionFile: coldFirst.sessionFile,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    await reopenedCold.session.prompt("turn 3 cold reopened writable");
    const [c0, c1, c2] = readDeclared(coldFirst.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("write"), false);
    assert.equal(c1.includes("write"), false);
    assert.equal(
      c2.includes("write"),
      false,
      "cold reopen with unchanged +write deferred settings must keep deactivated write off",
    );
  },
);

nodeTest(
  "explicit non-modifier defaultTools list preserves extension editors and activates named defaultActive: false tools",
  async (t) => {
    const child = await openChild(t, {
      readOnly: true,
      settings: { defaultTools: ["read", "bash", "edit", "write"] },
    });
    await child.session.prompt("turn 1 read-only with explicit defaultTools");
    child.setReadOnly(false);
    await child.session.prompt("turn 2 hot promoted with explicit defaultTools");
    const [t0, t1] = readDeclared(child.logFile);
    assert.ok(t0 !== undefined && t1 !== undefined);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(t0.includes(tool), false, `read-only must omit ${tool}`);
      assert.equal(
        t1.includes(tool),
        true,
        `explicit built-in defaultTools list must restore ${tool} on promotion`,
      );
    }

    // Naming a defaultActive: false extension tool in a non-modifier list must activate it on promotion.
    const named = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["read", "write_files"] },
    });
    await named.session.prompt("turn 1 read-only with named write_files");
    named.setReadOnly(false);
    await named.session.prompt("turn 2 hot promoted with named write_files");
    const [n0, n1] = readDeclared(named.logFile);
    assert.ok(n0 !== undefined && n1 !== undefined);
    assert.equal(n0.includes("write_files"), false);
    assert.equal(
      n1.includes("write_files"),
      true,
      "defaultTools naming write_files must activate defaultActive: false write_files on promotion",
    );
    assert.equal(n1.includes("replace_text"), true);
    assert.equal(n1.includes("apply_patch"), true);
    assert.equal(n1.includes("edit"), false);
    assert.equal(n1.includes("write"), false);

    // Explicit -write_files modifier after listing write_files still wins.
    const excluded = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["read", "write_files", "-write_files"] },
    });
    await excluded.session.prompt("turn 1 read-only with write_files then -write_files");
    excluded.setReadOnly(false);
    await excluded.session.prompt("turn 2 hot promoted with write_files then -write_files");
    const [x0, x1] = readDeclared(excluded.logFile);
    assert.ok(x0 !== undefined && x1 !== undefined);
    assert.equal(x0.includes("write_files"), false);
    assert.equal(x1.includes("write_files"), false);
  },
);

nodeTest(
  "reopening read-only after changing -apply_patch to +apply_patch activates apply_patch on both hot promote and cold reopen",
  async (t) => {
    const startWithMinusAndReopenReadOnly = async () => {
      const first = await openChild(t, {
        readOnly: true,
        settings: { defaultTools: ["-apply_patch"] },
      });
      await first.session.prompt("turn 1 read-only with -apply_patch");
      const meta1 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta1 !== undefined);
      assert.equal(meta1.inactive?.includes("apply_patch"), true);
      assert.equal(meta1.inactiveOverrides?.includes("apply_patch") ?? false, false);

      const firstSession = first.session;
      const saved1 = isParkable(firstSession)
        ? await (async () => {
            const hold = await firstSession.acquireWorkingSession({
              boundary: "settled",
              entries: "journal",
            });
            try {
              return hold.state;
            } finally {
              await hold.release();
            }
          })()
        : undefined;

      const reopen = async (
        readOnly: boolean,
        saved: WorkingState | undefined,
        token: string,
        setReadOnlyRef?: { current: boolean },
      ) => {
        const cwd = path.join(first.root, "cwd");
        const agentDir = path.join(first.root, "agent");
        fs.writeFileSync(
          path.join(agentDir, "settings.json"),
          JSON.stringify({ defaultTools: ["+apply_patch"] }),
        );
        const reopened =
          saved !== undefined && first.sdk.openWorkingSession !== undefined
            ? first.sdk.openWorkingSession(saved)
            : first.sdk.SessionManager.open(first.sessionFile);
        const launch: Launch = {
          ...usageLaunch(first.sessionFile),
          cwd,
          agentDir,
          sdk: packageRoot(),
          entry: runtimeEntry(),
          sessionId: reopened.getSessionId(),
          context: "fresh",
          provider: "ro-schema-fixture",
          model: "test-model",
          thinking: "off",
          trusted: true,
          ...(readOnly ? { readOnly: true } : {}),
        };
        const prepared = await prepareChildServices(first.sdk, launch, saved);
        const runtime = await first.sdk.createAgentSessionRuntime(
          childRuntime(
            first.sdk,
            launch,
            {
              directory: first.root,
              token,
              activeLaunch: () => {
                const { readOnly: _previous, ...rest } = launch;
                const isReadOnly = setReadOnlyRef?.current ?? readOnly;
                return isReadOnly ? { ...rest, readOnly: true } : rest;
              },
              saved,
              started: () => undefined,
              tool: () => undefined,
            },
            prepared,
          ),
          { cwd, agentDir, sessionManager: reopened },
        );
        t.after(() => runtime.dispose());
        // Apply after createAgentSessionRuntime because Fitch Pi workingSession restores saved.settings during session creation.
        if (saved !== undefined) {
          prepared.services.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
        }
        await runtime.session.bindExtensions({ mode: "print" });
        return runtime.session;
      };

      const readOnlyFlag = { current: true };
      const secondSession = await reopen(true, saved1, "hop-ro", readOnlyFlag);
      await secondSession.prompt("turn 2 reopened read-only with +apply_patch");
      const meta2 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta2 !== undefined);
      assert.equal(
        meta2.inactiveOverrides?.includes("apply_patch") ?? false,
        false,
        "persisted -apply_patch inactive must not be promoted into inactiveOverrides when settings switch to +apply_patch",
      );
      return { first, secondSession, readOnlyFlag, reopen };
    };

    // Cold reopen path: -apply_patch -> reopen read-only (+apply_patch) -> cold reopen writable (+apply_patch).
    const cold = await startWithMinusAndReopenReadOnly();
    const coldSecond = cold.secondSession;
    const saved2 = isParkable(coldSecond)
      ? await (async () => {
          const hold = await coldSecond.acquireWorkingSession({
            boundary: "settled",
            entries: "journal",
          });
          try {
            return hold.state;
          } finally {
            await hold.release();
          }
        })()
      : undefined;
    const thirdSession = await cold.reopen(false, saved2, "hop-rw");
    await thirdSession.prompt("turn 3 reopened writable with +apply_patch");
    const [c0, c1, c2] = readDeclared(cold.first.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("apply_patch"), false);
    assert.equal(c1.includes("apply_patch"), false);
    assert.equal(
      c2.includes("apply_patch"),
      true,
      "cold reopening writable with +apply_patch after a read-only hop must activate apply_patch",
    );

    // Hot promotion path: -apply_patch -> reopen read-only (+apply_patch) -> hot promote same running child.
    const hot = await startWithMinusAndReopenReadOnly();
    hot.readOnlyFlag.current = false;
    await hot.secondSession.prompt("turn 3 hot promoted same child with +apply_patch");
    const [h0, h1, h2] = readDeclared(hot.first.logFile);
    assert.ok(h0 !== undefined && h1 !== undefined && h2 !== undefined);
    assert.equal(h0.includes("apply_patch"), false);
    assert.equal(h1.includes("apply_patch"), false);
    assert.equal(
      h2.includes("apply_patch"),
      true,
      "hot promoting the same reopened read-only child with +apply_patch must activate apply_patch",
    );
  },
);

nodeTest(
  "writable settings-excluded and defaultActive: false editors activate on hot promotion after settings switch to +name",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-invariant1-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-edit", "-apply_patch"] }),
    );
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFile = path.join(root, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile, [
      "write_files",
    ]);
    const sessionFile = path.join(root, "child.jsonl");
    const header = sdk.SessionManager.create(cwd, root).getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    const reopened = sdk.SessionManager.open(sessionFile);
    const baseLaunch: Launch = {
      ...usageLaunch(sessionFile),
      cwd,
      agentDir,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const prepared = await prepareChildServices(sdk, baseLaunch, undefined);
    let active: Launch = baseLaunch;
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunch,
        {
          directory: root,
          token: "inv1",
          activeLaunch: () => active,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        prepared,
      ),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    await runtime.session.bindExtensions({ mode: "print" });
    if (typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
      // Official Pi does not apply defaultTools -name modifiers to extension tools during registration.
      runtime.session.setActiveToolsByName(
        runtime.session.getActiveToolNames().filter((name) => name !== "apply_patch"),
      );
    }
    await runtime.session.prompt(
      "turn 1 writable with -edit, -apply_patch, defaultActive:false write_files",
    );
    active = { ...baseLaunch, readOnly: true };
    await runtime.session.prompt("turn 2 hot demoted read-only");
    const meta = read(path.join(root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(meta !== undefined);
    assert.equal(meta.inactiveOverrides?.includes("edit") ?? false, false);
    assert.equal(meta.inactiveOverrides?.includes("apply_patch") ?? false, false);
    assert.equal(meta.inactiveOverrides?.includes("write_files") ?? false, false);
    prepared.services.settingsManager.applyOverrides({
      defaultTools: ["+edit", "+apply_patch", "+write_files"],
    });
    active = baseLaunch;
    await runtime.session.prompt("turn 3 hot promoted with +edit, +apply_patch, +write_files");
    const [t0, t1, t2] = readDeclared(logFile);
    assert.ok(t0 !== undefined && t1 !== undefined && t2 !== undefined);
    for (const tool of ["edit", "apply_patch", "write_files"] as const) {
      assert.equal(t0.includes(tool), false, `writable initial turn must omit ${tool}`);
      assert.equal(t1.includes(tool), false, `read-only turn must omit ${tool}`);
      assert.equal(
        t2.includes(tool),
        true,
        `hot promotion after switching to +${tool} must activate ${tool}`,
      );
    }
  },
);

nodeTest(
  "reopening read-only with deferred -write/-replace_text changed to +name restores both on hot promote and cold reopen",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }

    const startAndReopenReadOnly = async () => {
      const exposure = { write: "deferred", replace_text: "deferred" };
      const first = await openChild(t, {
        readOnly: true,
        settings: {
          defaultTools: ["-write", "-replace_text"],
          toolExposure: exposure,
        },
      });
      await first.session.prompt("turn 1 read-only with deferred -write and -replace_text");
      const meta1 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta1 !== undefined);
      assert.equal(meta1.inactiveOverrides?.includes("write") ?? false, false);
      assert.equal(meta1.inactiveOverrides?.includes("replace_text") ?? false, false);

      const firstSession = first.session;
      const saved1 = isParkable(firstSession)
        ? await (async () => {
            const hold = await firstSession.acquireWorkingSession({
              boundary: "settled",
              entries: "journal",
            });
            try {
              return hold.state;
            } finally {
              await hold.release();
            }
          })()
        : undefined;

      const reopen = async (
        readOnly: boolean,
        saved: WorkingState | undefined,
        token: string,
        readOnlyRef?: { current: boolean },
      ) => {
        const cwd = path.join(first.root, "cwd");
        const agentDir = path.join(first.root, "agent");
        const nextSettings = {
          defaultTools: ["+write", "+replace_text"],
          toolExposure: exposure,
        };
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(nextSettings));
        const reopened =
          saved !== undefined && first.sdk.openWorkingSession !== undefined
            ? first.sdk.openWorkingSession(saved)
            : first.sdk.SessionManager.open(first.sessionFile);
        const launch: Launch = {
          ...usageLaunch(first.sessionFile),
          cwd,
          agentDir,
          sdk: packageRoot(),
          entry: runtimeEntry(),
          sessionId: reopened.getSessionId(),
          context: "fresh",
          provider: "ro-schema-fixture",
          model: "test-model",
          thinking: "off",
          trusted: true,
          ...(readOnly ? { readOnly: true } : {}),
        };
        const prepared = await prepareChildServices(first.sdk, launch, saved);
        const runtime = await first.sdk.createAgentSessionRuntime(
          childRuntime(
            first.sdk,
            launch,
            {
              directory: first.root,
              token,
              activeLaunch: () => {
                const { readOnly: _previous, ...rest } = launch;
                const isReadOnly = readOnlyRef?.current ?? readOnly;
                return isReadOnly ? { ...rest, readOnly: true } : rest;
              },
              saved,
              started: () => undefined,
              tool: () => undefined,
            },
            prepared,
          ),
          { cwd, agentDir, sessionManager: reopened },
        );
        t.after(() => runtime.dispose());
        if (saved !== undefined) {
          prepared.services.settingsManager.applyOverrides(nextSettings);
        }
        await runtime.session.bindExtensions({ mode: "print" });
        return runtime.session;
      };

      const readOnlyFlag = { current: true };
      const secondSession = await reopen(true, saved1, "inv2-ro", readOnlyFlag);
      await secondSession.prompt("turn 2 reopened read-only with +write and +replace_text");
      const meta2 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta2 !== undefined);
      assert.equal(meta2.inactiveOverrides?.includes("write") ?? false, false);
      assert.equal(meta2.inactiveOverrides?.includes("replace_text") ?? false, false);
      return { first, secondSession, readOnlyFlag, reopen };
    };

    const hot = await startAndReopenReadOnly();
    hot.readOnlyFlag.current = false;
    await hot.secondSession.prompt("turn 3 hot promoted");
    const [h0, h1, h2] = readDeclared(hot.first.logFile);
    assert.ok(h0 !== undefined && h1 !== undefined && h2 !== undefined);
    for (const tool of ["write", "replace_text"] as const) {
      assert.equal(h0.includes(tool), false);
      assert.equal(h1.includes(tool), false);
      assert.equal(
        h2.includes(tool),
        true,
        `hot promotion after read-only reopen with +${tool} deferred must restore ${tool}`,
      );
    }

    const cold = await startAndReopenReadOnly();
    const coldSecond = cold.secondSession;
    const saved2 = isParkable(coldSecond)
      ? await (async () => {
          const hold = await coldSecond.acquireWorkingSession({
            boundary: "settled",
            entries: "journal",
          });
          try {
            return hold.state;
          } finally {
            await hold.release();
          }
        })()
      : undefined;
    const thirdSession = await cold.reopen(false, saved2, "inv2-rw");
    await thirdSession.prompt("turn 3 cold reopened writable");
    const [c0, c1, c2] = readDeclared(cold.first.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    for (const tool of ["write", "replace_text"] as const) {
      assert.equal(c0.includes(tool), false);
      assert.equal(c1.includes(tool), false);
      assert.equal(
        c2.includes(tool),
        true,
        `cold reopen after read-only reopen with +${tool} deferred must restore ${tool}`,
      );
    }

    // All editors deferred with -edit/-write writes an empty { tools: [] } marker; cold writable reopen with +edit/+write must still run overrides.
    const allDeferred = Object.fromEntries(EDIT_SCHEMA_TOOLS.map((name) => [name, "deferred"]));
    const emptyMarker = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["-edit", "-write"],
        toolExposure: allDeferred,
      },
    });
    await emptyMarker.session.prompt("turn 1 read-only with all editors deferred and -edit/-write");
    assert.deepEqual(read(path.join(emptyMarker.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: [],
    });
    const emptyMarkerSession = emptyMarker.session;
    assert.ok(isParkable(emptyMarkerSession));
    const emptyHold = await emptyMarkerSession.acquireWorkingSession({
      boundary: "settled",
      entries: "journal",
    });
    const emptySaved = emptyHold.state;
    await emptyHold.release();
    const emptyCwd = path.join(emptyMarker.root, "cwd");
    const emptyAgentDir = path.join(emptyMarker.root, "agent");
    const emptyNextSettings = {
      defaultTools: ["+edit", "+write"],
      toolExposure: allDeferred,
    };
    fs.writeFileSync(path.join(emptyAgentDir, "settings.json"), JSON.stringify(emptyNextSettings));
    const emptyReopened =
      emptyMarker.sdk.openWorkingSession !== undefined
        ? emptyMarker.sdk.openWorkingSession(emptySaved)
        : emptyMarker.sdk.SessionManager.open(emptyMarker.sessionFile);
    const emptyLaunch: Launch = {
      ...usageLaunch(emptyMarker.sessionFile),
      cwd: emptyCwd,
      agentDir: emptyAgentDir,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionId: emptyReopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const emptyPrepared = await prepareChildServices(emptyMarker.sdk, emptyLaunch, emptySaved);
    const emptyRuntime = await emptyMarker.sdk.createAgentSessionRuntime(
      childRuntime(
        emptyMarker.sdk,
        emptyLaunch,
        {
          directory: emptyMarker.root,
          token: "empty-marker-rw",
          activeLaunch: () => emptyLaunch,
          saved: emptySaved,
          started: () => undefined,
          tool: () => undefined,
        },
        emptyPrepared,
      ),
      { cwd: emptyCwd, agentDir: emptyAgentDir, sessionManager: emptyReopened },
    );
    t.after(() => emptyRuntime.dispose());
    emptyPrepared.services.settingsManager.applyOverrides(emptyNextSettings);
    await emptyRuntime.session.bindExtensions({ mode: "print" });
    await emptyRuntime.session.prompt("turn 2 cold reopened writable with +edit/+write");
    assert.equal(fs.existsSync(path.join(emptyMarker.root, SUPPRESSED_FILE)), false);
    const [e0, e1] = readDeclared(emptyMarker.logFile);
    assert.ok(e0 !== undefined && e1 !== undefined);
    for (const tool of NATIVE_EDIT_TOOLS) {
      assert.equal(e0.includes(tool), false);
      assert.equal(
        e1.includes(tool),
        true,
        `cold writable reopen from empty { tools: [] } marker with +${tool} deferred must activate ${tool}`,
      );
    }
  },
);
