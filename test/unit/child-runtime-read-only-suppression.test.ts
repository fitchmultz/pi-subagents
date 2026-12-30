import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childRuntime, prepareChildServices } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { EDIT_TOOLS } from "../../src/agent/mutation-input.ts";
import { read } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  EDIT_SCHEMA_TOOLS,
  SUPPRESSED_FILE,
  isParkable,
  openChild,
  park,
  readDeclared,
  readToolResults,
  suppressedSchema,
  writeEditorFixtureExtension,
} from "../support/child-runtime-read-only.ts";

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
    const savedWritable = await park(first);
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
    const savedReadOnly = await park(resumedWritable);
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
    const saved = await park(first);

    const cwd = path.join(first.root, "cwd");
    const agentDir = path.join(first.root, "agent");
    const sdk = first.sdk;
    const sdkRoot = packageRoot();
    const reopened =
      saved !== undefined && sdk.openWorkingSession !== undefined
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
