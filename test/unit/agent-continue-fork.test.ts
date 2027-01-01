import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import nativeFS, * as fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { subscribeInventory } from "../../src/agent/inventory-events.ts";
import { continuationThinkingDiagnostics, prepareLaunch } from "../../src/agent/launch.ts";
import {
  runDirectories,
  runDirectory,
  savedLaunch,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { record } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { usageLaunch } from "../support/agent-launch.ts";

nodeTest("a continuation preserves the fork boundary and the run name in its saved launch", (t) => {
  using fixture = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "successor-launch-"));
  const base = fixture.path;
  const launch: Launch = {
    ...usageLaunch(path.join(base, "child.jsonl")),
    sdk: packageRoot(),
    context: "fork",
    forkParentEntryId: null,
    name: "Historical child",
    persistent: false,
  };
  write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
  const enrolled: string[] = [];
  const unsubscribe = subscribeInventory(
    base,
    () => assert.fail("enrollment must not publish an inventory wake"),
    (id) => {
      assert.equal(savedLaunch(base, id, launch.owner).predecessor, launch.id);
      assert.deepEqual(
        record(
          JSON.parse(
            fs.readFileSync(path.join(runDirectory(base, launch.id), "successor.json"), "utf8"),
          ),
        ),
        { id },
      );
      enrolled.push(id);
    },
  );
  t.after(unsubscribe);
  const next = successor(base, savedLaunch(base, launch.id, launch.owner), "Follow up");
  assert.ok(next);
  assert.deepEqual(enrolled, [next.id]);
  const saved = record(
    JSON.parse(fs.readFileSync(path.join(runDirectory(base, next.id), "launch.json"), "utf8")),
  );
  assert.equal(saved["name"], "Historical child");
  assert.equal(saved["forkParentEntryId"], null);
  assert.equal(saved["persistent"], false);
  assert.equal(saved["predecessor"], launch.id);
  assert.equal(saved["prompt"], "Follow up");
});

nodeTest(
  "delegate forks through a named entry on another branch without moving the main",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-entry-"));
    const base = path.join(root, "runs");
    const current = path.join(root, "current");
    fs.mkdirSync(base);
    fs.mkdirSync(current);
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: root,
      sessionManager: manager,
    });
    t.after(async () => {
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const first = manager.appendMessage({
      role: "user",
      content: "Choose an approach",
      timestamp: 1,
    });
    const decision = manager.appendCustomEntry("decision", { choice: "A" });
    manager.appendCustomEntry("later", { private: true });
    manager.branch(first);
    const tip = manager.appendCustomEntry("decision", { choice: "B" });
    const launch = (forkEntryId: string, context?: "fresh" | "fork") =>
      prepareLaunch({
        input: {
          prompt: "Compare",
          cwd: root,
          forkEntryId,
          ...(context !== undefined ? { context } : {}),
        },
        context: native.context,
        owner: manager.getSessionId(),
        base,
        agentDir: root,
        executionCwd: current,
        thinking: "off",
      });
    await assert.rejects(launch(decision), /forkEntryId requires context: "fork"/u);
    await assert.rejects(launch(decision, "fresh"), /forkEntryId requires context: "fork"/u);
    await assert.rejects(launch("unknown", "fork"), /Unknown forkEntryId/u);
    assert.deepEqual(fs.readdirSync(base), []);
    const child = await launch(decision, "fork");
    const journal = SessionManager.open(child.sessionFile);
    assert.equal(child.forkParentEntryId, decision);
    assert.equal(child.explicitCwd, true);
    assert.equal(child.cwd, root);
    assert.equal(journal.getCwd(), root);
    assert.equal(journal.getHeader()?.parentSession, manager.getSessionFile());
    assert.equal(Reflect.get(journal.getHeader() ?? {}, "cacheSessionId"), manager.getSessionId());
    assert.deepEqual(
      journal.getEntries().map((entry) => entry.id),
      manager.getBranch(decision).map((entry) => entry.id),
    );
    assert.equal(manager.getLeafId(), tip);
  },
);

nodeTest(
  "fork and continuation cache diagnostics account for the active authentication route",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-diag-"));
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: root,
      sessionManager: manager,
    });
    t.after(async () => {
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const base = path.join(root, "runs");
    fs.mkdirSync(base, { recursive: true });
    const baseModel = native.context.model;
    assert.ok(baseModel !== undefined);
    const geminiModel = {
      ...baseModel,
      provider: "google",
      id: "gemini-4-neon",
      api: "google-interactions",
      compat: {},
    };
    const codexMidEffortModel = {
      ...baseModel,
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      api: "openai-codex-responses",
      compat: { supportsMidConvoEffort: true },
    };
    const chatgptRotateModel = {
      ...baseModel,
      provider: "chatgpt-rotate",
      id: "gpt-6.2-sol",
      api: "openai-codex-responses",
      compat: { supportsMidConvoEffort: true },
    };
    const openai = { ...codexMidEffortModel, provider: "openai", api: "openai-responses" };
    const claude = {
      ...baseModel,
      provider: "anthropic",
      id: "claude-opus-5",
      api: "anthropic-messages",
      reasoning: true,
      thinkingLevelMap: {},
      compat: { supportsMidConvoEffort: true },
    };
    const adaptiveOnly = { ...claude, id: "claude-opus-5-5", thinkingLevelMap: { off: null } };
    const models = [
      geminiModel,
      codexMidEffortModel,
      chatgptRotateModel,
      openai,
      claude,
      adaptiveOnly,
    ];
    const makeCtx = (parentModel: typeof geminiModel, oauth = false) => ({
      cwd: root,
      isProjectTrusted: () => true,
      model: parentModel,
      modelRegistry: {
        find: (provider: string, id: string) =>
          models.find((m) => m.provider === provider && m.id === id),
        getAll: () => models,
        getAvailable: () => models,
        isUsingOAuth: () => oauth,
      },
      sessionManager: native.context.sessionManager,
    });

    // 1. Cross-model fork warns about likely cache loss.
    const crossDiag: string[] = [];
    await prepareLaunch({
      input: { prompt: "Fork across models", context: "fork", model: "openai-codex/gpt-6.2-sol" },
      context: makeCtx(geminiModel),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "medium",
      executionCwd: root,
      onDiagnostic: (msg) => crossDiag.push(msg),
    });
    assert.equal(crossDiag.length, 1);
    assert.match(crossDiag[0] ?? "", /may miss the parent prompt cache/u);

    // 2. Same-model fork with thinking mismatch on Gemini (lacks supportsMidConvoEffort) emits warning.
    const geminiThinkingDiag: string[] = [];
    await prepareLaunch({
      input: { prompt: "Fork Gemini thinking change", context: "fork", thinking: "high" },
      context: makeCtx(geminiModel),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "low",
      executionCwd: root,
      onDiagnostic: (msg) => geminiThinkingDiag.push(msg),
    });
    assert.equal(geminiThinkingDiag.length, 1);
    assert.match(geminiThinkingDiag[0] ?? "", /Changing thinking \(low -> high\)/u);

    // 3. Same-model fork with thinking mismatch on chatgpt-rotate emits warning even with compat flag.
    const rotateThinkingDiag: string[] = [];
    await prepareLaunch({
      input: { prompt: "Fork chatgpt-rotate thinking change", context: "fork", thinking: "high" },
      context: makeCtx(chatgptRotateModel),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "low",
      executionCwd: root,
      onDiagnostic: (msg) => rotateThinkingDiag.push(msg),
    });
    assert.equal(rotateThinkingDiag.length, 1);
    assert.match(rotateThinkingDiag[0] ?? "", /chatgpt-rotate\/gpt-6\.2-sol/u);

    // 4. Clean same-model fork (matching thinking) and mid-convo-effort model thinking change emit NO warning.
    const cleanDiag: string[] = [];
    await prepareLaunch({
      input: { prompt: "Clean fork", context: "fork" },
      context: makeCtx(geminiModel),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "medium",
      executionCwd: root,
      onDiagnostic: (msg) => cleanDiag.push(msg),
    });
    await prepareLaunch({
      input: { prompt: "Mid-convo effort fork", context: "fork", thinking: "high" },
      context: makeCtx(codexMidEffortModel),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "low",
      executionCwd: root,
      onDiagnostic: (msg) => cleanDiag.push(msg),
    });
    assert.deepEqual(cleanDiag, []);

    // Sign-in and API keys share the same OpenAI catalog entry.
    const warnings = (model: typeof geminiModel, oauth: boolean) =>
      continuationThinkingDiagnostics({
        provider: model.provider,
        modelId: model.id,
        previousThinking: "low",
        nextThinking: "high",
        ctx: makeCtx(model, oauth),
      });
    assert.equal(warnings(openai, true).length, 1);
    assert.deepEqual(warnings(openai, false), []);
    assert.deepEqual(warnings(codexMidEffortModel, true), []);
    assert.equal(warnings(chatgptRotateModel, false).length, 1);
    assert.equal(warnings(geminiModel, false).length, 1);
    assert.equal(warnings({ ...openai, id: "missing" }, false).length, 1);

    const forkWarnings: string[] = [];
    await prepareLaunch({
      input: { prompt: "Disable thinking", context: "fork", thinking: "off" },
      context: makeCtx(claude),
      base,
      owner: "owner-diag",
      agentDir: root,
      thinking: "high",
      executionCwd: root,
      onDiagnostic: (msg) => forkWarnings.push(msg),
    });
    assert.match(forkWarnings[0] ?? "", /Changing thinking \(high -> off\)/u);
    assert.deepEqual(warnings(claude, false), []);
    for (const model of [claude, adaptiveOnly]) {
      const diagnostics = continuationThinkingDiagnostics({
        provider: model.provider,
        modelId: model.id,
        previousThinking: "off",
        nextThinking: "high",
        ctx: makeCtx(model),
      });
      assert.equal(diagnostics.length, model === claude ? 1 : 0);
    }
  },
);

nodeTest(
  "prepareLaunch fails fast on aborted signal or unknown forkEntryId before preflight and fsyncs sessionFile before launch.json",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-imp089-"));
    const base = path.join(root, "runs");
    fs.mkdirSync(base, { recursive: true });
    const manager = SessionManager.create(root, path.join(root, "parent"));
    const native = await createNativeSessionFixture({
      agentDir: root,
      cwd: root,
      sessionManager: manager,
    });
    t.after(async () => {
      await native.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const forkSpy = t.mock.method(childProcess, "fork");
    syncBuiltinESMExports();
    t.after(() => {
      forkSpy.mock.restore();
      syncBuiltinESMExports();
    });

    // 1) Aborted signal rejects immediately at entry without forking or creating run dirs.
    const aborted = new AbortController();
    aborted.abort(new DOMException("already aborted", "AbortError"));
    await assert.rejects(
      prepareLaunch({
        signal: aborted.signal,
        input: { prompt: "Aborted" },
        context: native.context,
        owner: manager.getSessionId(),
        base,
        agentDir: root,
        executionCwd: root,
        thinking: "off",
      }),
      { name: "AbortError" },
    );
    assert.equal(forkSpy.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(base), []);

    // 2) Unknown forkEntryId fails before selectLaunchModel() / preflight even when cwd differs.
    const otherCwd = path.join(root, "other-cwd");
    fs.mkdirSync(otherCwd, { recursive: true });
    await assert.rejects(
      prepareLaunch({
        input: {
          prompt: "Fork bad entry",
          cwd: otherCwd,
          context: "fork",
          forkEntryId: "does-not-exist",
          model: "some-provider/some-model",
        },
        context: native.context,
        owner: manager.getSessionId(),
        base,
        agentDir: root,
        executionCwd: root,
        thinking: "off",
      }),
      /Unknown forkEntryId "does-not-exist"/u,
    );
    assert.equal(forkSpy.mock.callCount(), 0, "unknown forkEntryId must not spawn preflight");
    assert.deepEqual(fs.readdirSync(base), []);

    // 3) Successful prepareLaunch fsyncs sessionFile before launch.json is published.
    const durablePaths: string[] = [];
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let failOwnerSync = false;
    const { open, writeFile } = fs.promises;
    const openSpy = t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (args[0] === base && failOwnerSync) {
          failOwnerSync = false;
          entered.resolve(undefined);
          await release.promise;
          throw new Error("controlled owner sync failure");
        }
        await sync();
        durablePaths.push(String(args[0]));
      };
      return handle;
    });
    const writeSpy = t.mock.method(
      fs.promises,
      "writeFile",
      async (...args: Parameters<typeof writeFile>) => {
        const [file, , options] = args;
        assert.ok(typeof file === "string");
        assert.ok(options !== null && typeof options === "object" && options.flush === true);
        await writeFile(...args);
        durablePaths.push(file);
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      openSpy.mock.restore();
      writeSpy.mock.restore();
      syncBuiltinESMExports();
    });

    const prepare = (prompt: string) =>
      prepareLaunch({
        input: { prompt },
        context: native.context,
        owner: manager.getSessionId(),
        base,
        agentDir: root,
        executionCwd: root,
        thinking: "off",
      });
    const launch = await prepare("Durable session");
    const directory = runDirectory(base, launch.id);
    const sessionSyncIdx = durablePaths.indexOf(launch.sessionFile);
    const launchSyncIdx = durablePaths.findIndex((file) =>
      file.startsWith(path.join(directory, "launch.json.")),
    );
    assert.notEqual(sessionSyncIdx, -1, "sessionFile must be fsynced");
    assert.notEqual(launchSyncIdx, -1, "launch.json must be fsynced");
    assert.ok(sessionSyncIdx < launchSyncIdx, "sessionFile must be fsynced before launch.json");
    if (fs.constants.O_DIRECTORY > 0) {
      const baseSyncIdx = durablePaths.indexOf(base);
      const directorySyncIdx = durablePaths.indexOf(directory);
      assert.ok(baseSyncIdx >= 0 && baseSyncIdx < sessionSyncIdx, "run directory entry is durable");
      assert.ok(
        launchSyncIdx < directorySyncIdx,
        "launch and command directory entries are durable",
      );
      const owner = manager.getSessionId();
      write(path.join(directory, "result.json"), {
        id: launch.id,
        owner,
        status: "completed",
        endedAt: 1,
      });
      let wakes = 0;
      const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
        wakes += 1;
      });
      t.after(() => watches.close());
      const scan = () => {
        const result = watches.scan(
          { where: "file", completions: () => new Map([[launch.id, "already-reported"]]) },
          base,
          owner,
          undefined,
          false,
          false,
        );
        watches.update(base, result.paths);
        return result;
      };
      scan();
      scan();
      const unsubscribe = subscribeInventory(
        base,
        () => assert.fail("an unpublished launch must not trigger an inventory wake"),
        (id) => watches.enroll(id),
      );
      t.after(unsubscribe);
      failOwnerSync = true;
      const rejected = assert.rejects(
        prepare("Failed owner sync"),
        /controlled owner sync failure/,
      );
      try {
        await entered.promise;
        const added = runDirectories(base).find((id) => id !== launch.id);
        assert.ok(added !== undefined, "the new run directory exists while its owner sync is held");
        assert.equal(fs.existsSync(path.join(runDirectory(base, added), "launch.json")), false);
        await t.waitFor(() =>
          assert.ok(wakes > 0, "the native owner watch observed the new directory"),
        );
        const stats = t.mock.method(nativeFS, "statSync");
        syncBuiltinESMExports();
        try {
          const result = scan();
          assert.deepEqual(result.invalidated, new Set([added]));
          assert.equal(result.awaitedRunIds.size, 0, "an unpublished launch is not pending work");
          assert.equal(
            stats.mock.calls.filter(({ arguments: [file] }) =>
              String(file).startsWith(directory + path.sep),
            ).length,
            0,
            "a launch blocked on directory sync must not revalidate settled history",
          );
        } finally {
          stats.mock.restore();
          syncBuiltinESMExports();
        }
        const before = durablePaths.filter((file) => file === base).length;
        const results = await Promise.allSettled([
          prepare("Independent launch one"),
          prepare("Independent launch two"),
        ]);
        assert.ok(results.every((result) => result.status === "fulfilled"));
        assert.equal(durablePaths.filter((file) => file === base).length - before, 1);
      } finally {
        release.resolve(undefined);
        await rejected;
      }
      await prepare("New launch after failed batch");
    }
  },
);
