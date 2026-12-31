import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childRuntime, prepareChildServices } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { read } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  EDIT_SCHEMA_TOOLS,
  SUPPRESSED_FILE,
  isParkable,
  openChild,
  park,
  readDeclared,
  suppressedSchema,
  writeEditorFixtureExtension,
} from "../support/child-runtime-read-only.ts";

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
