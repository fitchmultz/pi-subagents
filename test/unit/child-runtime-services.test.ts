import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
  childRuntime,
  childServiceOptions,
  prepareChildServices,
  type PreparedChild,
} from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { parkedState } from "../../src/agent/parking.ts";
import { runDirectory } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  CHILD_FIXTURE_ID,
  openChildFixture,
  parkChildFixture,
  prepareChildFixture,
  readToolExposureSetting,
  withChildEnv,
  writeFixtureSettings,
} from "../support/child-runtime-request-fixture.ts";

nodeDescribe("child runtime service ownership", () => {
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
      withChildEnv(launch.owner);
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

  nodeIt("pins only a resolved launch provider during preflight", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-preflight-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sdk = await loadSDK(packageRoot());
    const target = { cwd: root, agentDir: root, entry: runtimeEntry(), trusted: false };
    assert.equal(
      childServiceOptions(sdk, { ...target, provider: " fixture " }, undefined).startupProvider,
      "fixture",
    );
    for (const request of [target, { ...target, provider: "   " }]) {
      assert.ok(!Object.hasOwn(childServiceOptions(sdk, request, undefined), "startupProvider"));
    }
  });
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
