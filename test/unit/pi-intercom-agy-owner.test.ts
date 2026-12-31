import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { publishAttachment } from "../../src/agent/attachment.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { prepareHeadlessLaunch } from "../../src/agent/launch.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerDelegate, releaseOwnerAttachment } from "../../src/agent/run-controls.ts";
import { write } from "../../src/agent/storage.ts";
import { agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatus,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import {
  buildTestLaunch,
  seedStoredRun,
  spawnDetachedSleeper,
} from "../support/agy-unit-fixtures.ts";
import { readJson, record, strings, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { waitForValue } from "../support/native-readiness.ts";

nodeTest(
  "ExternalAgentOwner rejects context:fork and unconfigured headless models cleanly and lists empty inventory",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env["HOME"]), "agy-owner-unit-"));
    deferCleanup(t, () => removeTempDir(cwd));
    const owner = new ExternalAgentOwner({
      owner: agyPeerId("conv-unit-owner"),
      cwd: () => cwd,
      deliverNotice: () => Promise.resolve(),
    });
    deferCleanup(t, () => owner.close());

    const emptyList = await owner.runs({ action: "list" });
    assert.notEqual(emptyList.isError, true);
    assert.equal(existsSync(owner.base), false);

    const forkResult = await owner.delegate(
      { prompt: "Audit token scope", context: "fork" },
      undefined,
    );
    assert.equal(forkResult.isError, true);
    assert.match(text(forkResult.content[0]?.text), /native Pi session journal to fork/);
    assert.match(text(forkResult.content[0]?.text), /context: "fresh"/);
    assert.equal(existsSync(owner.base), false);

    const noModelResult = await owner.delegate({ prompt: "Audit token scope" }, undefined);
    assert.equal(noModelResult.isError, true);
    assert.match(text(noModelResult.content[0]?.text), /No selected model; no fallback was used\./);
  },
);

nodeTest(
  "prepareHeadlessLaunch settles healthy extension providers without failing on an unrelated broken provider",
  async (t) => {
    const root = mkdtempSync(path.join(text(process.env["HOME"]), "agy-broken-provider-"));
    deferCleanup(t, () => removeTempDir(root));
    const agentDir = path.join(root, "agent");
    const workspace = path.join(root, "ws");
    const base = path.join(root, "runs");
    const extFile = path.join(root, "mixed-providers.mjs");
    const brokenOnlyExt = path.join(root, "broken-only.mjs");
    for (const dir of [agentDir, workspace, base]) {
      mkdirSync(dir, { recursive: true });
    }

    const loadNativeAiPath = fileURLToPath(new URL("../support/native-host.ts", import.meta.url));
    writeFileSync(path.join(workspace, "provider-name"), "healthy-ext");
    writeFileSync(
      extFile,
      [
        'import { readFileSync } from "node:fs";',
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function mixedProviders(pi) {",
        "  globalThis.__AGY_LEAKED = true;",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  const healthy = fauxProvider({ provider: readFileSync("./provider-name", "utf8"), models: [{ id: "good-model", reasoning: true }] });',
        "  pi.registerProvider(healthy.provider);",
        "  pi.registerProvider({",
        "    ...healthy.provider,",
        '    id: "broken-ext",',
        '    getModels: () => healthy.provider.getModels().map((m) => ({ ...m, provider: "broken-ext" })),',
        '    auth: { apiKey: { resolve() { throw new Error("secret command failed"); } } },',
        "  });",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      brokenOnlyExt,
      [
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function brokenOnly(pi) {",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  const template = fauxProvider({ provider: "broken-only", models: [{ id: "good-model", reasoning: true }] });',
        '  pi.registerProvider({ ...template.provider, auth: { apiKey: { resolve() { throw new Error("vault locked"); } } } });',
        "}",
      ].join("\n"),
    );

    const writeSettings = (settings: Record<string, unknown>) =>
      writeFileSync(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ defaultProjectTrust: "always", ...settings }),
      );
    const prepare = (
      input: { readonly prompt: string; readonly model?: string },
      convId = "conv-mixed-providers",
      onDiagnostic?: (message: string) => void,
    ) =>
      prepareHeadlessLaunch({
        input,
        base,
        owner: agyPeerId(convId),
        agentDir,
        executionCwd: workspace,
        onDiagnostic,
      });

    writeSettings({
      defaultProvider: "healthy-ext",
      defaultModel: "good-model",
      defaultThinkingLevel: "medium",
      extensions: [extFile],
    });
    const explicit = await prepare({
      prompt: "Explicit model check",
      model: "healthy-ext/good-model",
    });
    assert.equal(explicit.provider, "healthy-ext");
    assert.equal(explicit.model, "good-model");

    const implicitDiagnostics: string[] = [];
    const implicit = await prepare(
      { prompt: "Implicit model check" },
      "conv-mixed-providers",
      (message) => implicitDiagnostics.push(message),
    );
    assert.equal(implicit.provider, "healthy-ext");
    assert.equal(implicit.model, "good-model");
    assert.equal(Reflect.get(globalThis, "__AGY_LEAKED"), undefined);
    assert.ok(
      implicitDiagnostics.some(
        (m) => m.includes('Provider "broken-ext"') && m.includes("secret command failed"),
      ),
      `expected broken-ext diagnostic, got ${JSON.stringify(implicitDiagnostics)}`,
    );

    writeSettings({ extensions: [extFile] });
    const fallbackDiagnostics: string[] = [];
    const fallback = await prepare(
      { prompt: "Available fallback check" },
      "conv-mixed-providers",
      (message) => fallbackDiagnostics.push(message),
    );
    assert.equal(fallback.provider, "healthy-ext");
    assert.equal(fallback.model, "good-model");
    assert.ok(
      fallbackDiagnostics.some(
        (m) => m.includes('Provider "broken-ext"') && m.includes("secret command failed"),
      ),
      `expected fallback diagnostic, got ${JSON.stringify(fallbackDiagnostics)}`,
    );

    writeSettings({ extensions: [brokenOnlyExt] });
    await assert.rejects(
      () => prepare({ prompt: "Broken only check" }, "conv-broken-only"),
      /No selected model; no fallback was used\..*Provider "broken-only".*vault locked/,
    );
  },
);

nodeTest(
  "ExternalAgentOwner prunes agy-receipts.json, retries receipt writes with or without pruning, and memoizes concurrent close()",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env["HOME"]), "agy-prune-cwd-"));
    const agentDir = text(
      process.env["PI_CODING_AGENT_DIR"] ?? path.join(text(process.env["HOME"]), ".pi", "agent"),
    );
    const ownerId = agyPeerId("conv-unit-prune");
    const delivered: string[] = [];
    const makeOwner = () =>
      new ExternalAgentOwner({
        owner: ownerId,
        cwd: () => cwd,
        deliverNotice: (notice, callbacks) => {
          delivered.push(notice.id);
          callbacks.commit();
          return Promise.resolve();
        },
      });
    const mkLaunch = (id: string, createdAt: number) =>
      buildTestLaunch({ id, owner: ownerId, cwd, agentDir, createdAt });

    const owner = makeOwner();
    deferCleanup(t, () => {
      removeTempDir(owner.base);
      removeTempDir(cwd);
    });
    deferCleanup(t, () => owner.close());

    const receiptsFile = path.join(owner.base, "agy-receipts.json");
    mkdirSync(owner.base, { recursive: true, mode: 0o700 });
    await owner.runs({ action: "list" });

    // Receipt write failure without pruning must not poison in-memory completionMap.
    if (process.getuid?.() !== 0) {
      const durableStored = seedStoredRun(owner.base, mkLaunch("run-durable-first", 900), 901);
      chmodSync(owner.base, 0o500);
      try {
        owner.scan();
        assert.deepEqual(delivered, ["run-durable-first"]);
        assert.equal(existsSync(receiptsFile), false);
      } finally {
        chmodSync(owner.base, 0o700);
      }
      owner.scan();
      assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), [
        "run-durable-first",
      ]);
      removeTempDir(durableStored.runDir);
      delivered.length = 0;
    }

    const keepStored = seedStoredRun(owner.base, mkLaunch("run-keep", 1000), 2000);
    const dropFileStored = seedStoredRun(owner.base, mkLaunch("run-drop-file", 1001), 2001);
    const dropDirStored = seedStoredRun(owner.base, mkLaunch("run-drop-dir", 1002), 2002);
    const settlingLaunch = mkLaunch("run-settling", 1003);
    const settlingStored = seedStoredRun(owner.base, settlingLaunch);

    owner.scan();
    assert.deepEqual(delivered, ["run-keep", "run-drop-file", "run-drop-dir"]);
    assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), [
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
    ]);

    // Re-scanning while completion files remain keeps them deduplicated and retained.
    owner.scan();
    assert.equal(delivered.length, 3);
    assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), [
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
    ]);

    // Removing completion files (or entire run dirs) and finishing the unfinished run prunes stale IDs.
    rmSync(dropFileStored.resultFile);
    removeTempDir(dropDirStored.runDir);
    write(settlingStored.resultFile, {
      id: settlingLaunch.id,
      owner: ownerId,
      status: "completed",
      endedAt: 2003,
    });
    owner.scan();

    assert.deepEqual(delivered, ["run-keep", "run-drop-file", "run-drop-dir", "run-settling"]);
    assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), [
      "run-keep",
      "run-settling",
    ]);
    owner.scan();
    assert.equal(delivered.filter((id) => id === "run-settling").length, 1);

    writeFileSync(dropFileStored.resultFile, "{");
    owner.scan();
    assert.equal(owner.hasActiveWork(), true, "in-flight notices still prevent retirement");
    await setImmediate();
    assert.equal(owner.hasActiveWork(), false, "a repair watch alone must not pin an idle peer");
    rmSync(dropFileStored.resultFile);
    owner.scan();
    assert.equal(owner.hasActiveWork(), true, "an unfinished run still prevents retirement");

    // Receipt write failure with concurrent pruning must not block notice delivery.
    const lateStored = seedStoredRun(owner.base, mkLaunch("run-late-complete", 3001), 3002);
    rmSync(keepStored.resultFile);
    if (process.getuid?.() !== 0) {
      chmodSync(owner.base, 0o500);
      try {
        owner.scan();
        assert.equal(delivered.includes("run-late-complete"), true);
      } finally {
        chmodSync(owner.base, 0o700);
      }
      owner.scan();
      assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), [
        "run-settling",
        "run-late-complete",
      ]);
    }
    removeTempDir(lateStored.runDir);

    // Concurrent close() callers share one shutdown promise.
    const c1 = owner.close();
    const c2 = owner.close();
    assert.equal(c1, c2);
    await Promise.all([c1, c2]);
    assert.equal(record(readJson(path.join(owner.base, "attachment.json")))["attached"], false);

    // Reconnecting after all remaining completion files are gone prunes the ledger to empty.
    removeTempDir(keepStored.runDir);
    removeTempDir(settlingStored.runDir);
    removeTempDir(dropFileStored.runDir);

    const owner2 = makeOwner();
    deferCleanup(t, () => owner2.close());
    await owner2.runs({ action: "list" });
    owner2.scan();
    assert.deepEqual(strings(record(readJson(receiptsFile))["completions"]), []);
  },
);

nodeTest(
  "shared owner controls refuse cancelled launches before enqueue and scope attachment release to the generation",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env["HOME"]), "owner-controls-"));
    deferCleanup(t, () => removeTempDir(dir));
    const base = path.join(dir, "owner-base");
    mkdirSync(base, { recursive: true });

    const preAborted = new AbortController();
    preAborted.abort();

    let prepareCalled = false;
    await assert.rejects(
      () =>
        executeOwnerDelegate({
          base,
          shutdown: new AbortController().signal,
          signal: preAborted.signal,
          prepareLaunch: () => {
            prepareCalled = true;
            return Promise.reject(new Error("unreachable"));
          },
          assertAttached: () => undefined,
        }),
      /Delegation cancelled before launch\./,
    );
    assert.equal(prepareCalled, false);

    const postAbort = new AbortController();
    const launch = buildTestLaunch({
      id: "run-post-abort",
      owner: "owner-1",
      cwd: dir,
      agentDir: dir,
      createdAt: 1000,
    });
    seedStoredRun(base, launch);
    await assert.rejects(
      () =>
        executeOwnerDelegate({
          base,
          shutdown: new AbortController().signal,
          signal: postAbort.signal,
          prepareLaunch: () => {
            postAbort.abort();
            return Promise.resolve(launch);
          },
          assertAttached: () => undefined,
        }),
      /Delegation cancelled after preparation; no run was started\./,
    );
    assert.equal(existsSync(path.join(base, launch.id, "commands", `${launch.id}.json`)), false);

    publishAttachment(base, ownIdentity(), "gen-active", false);
    const attachmentFile = path.join(base, "attachment.json");
    await releaseOwnerAttachment({
      base,
      owner: "owner-1",
      matches: (attachment) => attachment.generation === "gen-other",
      report: () => undefined,
    });
    assert.equal(record(readJson(attachmentFile))["attached"], true);

    await releaseOwnerAttachment({
      base,
      owner: "owner-1",
      matches: (attachment) => attachment.generation === "gen-active",
      report: () => undefined,
    });
    const released = record(readJson(attachmentFile));
    assert.equal(released["attached"], false);
    assert.equal(released["generation"], "gen-active");
  },
);

nodeTest(
  "ExternalAgentOwner publishes active subagent metadata with provider/model/thinking and preserves successor status inodes on close",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env["HOME"]), "agy-status-cwd-"));
    const agentDir = text(
      process.env["PI_CODING_AGENT_DIR"] ?? path.join(text(process.env["HOME"]), ".pi", "agent"),
    );
    const convId = "conv-status-unit-1234";
    const ownerId = agyPeerId(convId);
    const statusPath = harnessSubagentsStatusPath("agy", convId);
    const owner = new ExternalAgentOwner({
      owner: ownerId,
      cwd: () => cwd,
      deliverNotice: (_notice, callbacks) => {
        callbacks.commit();
        return Promise.resolve();
      },
    });
    deferCleanup(t, () => {
      removeTempDir(owner.base);
      removeTempDir(cwd);
      rmSync(statusPath, { force: true });
    });
    deferCleanup(t, () => owner.close());

    // Point actor locks at dedicated detached children so owner.close() never signals the test runner.
    const [activeChild, supersededChild] = await Promise.all([
      spawnDetachedSleeper(t),
      spawnDetachedSleeper(t),
    ]);

    const activeLaunch: Launch = {
      ...buildTestLaunch({
        id: "run-active-1",
        owner: ownerId,
        cwd,
        agentDir,
        createdAt: 2000,
      }),
      name: "auth-audit",
      provider: "openai-codex",
      model: "gpt-6.2-sol",
      thinking: "high",
      readOnly: true,
    };
    const supersededLaunch = buildTestLaunch({
      id: "run-superseded-1",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1500,
    });
    const activeStored = seedStoredRun(owner.base, activeLaunch);
    const supersededStored = seedStoredRun(owner.base, supersededLaunch);
    write(path.join(activeStored.runDir, "actor.lock", "process.json"), {
      ...ownIdentity(activeChild.pid),
      token: "tok-active-1",
    });
    write(path.join(activeStored.runDir, "waiting.json"), {
      since: 2010,
      work: [{ id: "bg-1", description: "watch CI checks" }],
    });
    write(path.join(supersededStored.runDir, "actor.lock", "process.json"), {
      ...ownIdentity(supersededChild.pid),
      token: "tok-superseded-1",
    });
    write(path.join(supersededStored.runDir, "successor.json"), { id: "run-active-1" });

    await owner.runs({ action: "list" });
    owner.scan();

    const published = await waitForValue(
      () => readHarnessSubagentsStatus("agy", convId),
      5_000,
      20,
    );
    assert.equal(published.activeCount, 1);
    assert.equal(published.conversationId, convId);
    assert.equal(published.owner, ownerId);
    assert.equal(published.mcpPid, process.pid);
    assert.equal(published.active.length, 1);
    const [row] = published.active;
    assert.ok(row !== undefined);
    assert.equal(row.id, "run-active-1");
    assert.equal(row.name, "auth-audit");
    assert.equal(row.provider, "openai-codex");
    assert.equal(row.model, "gpt-6.2-sol");
    assert.equal(row.thinking, "high");
    assert.equal(row.readOnly, true);
    assert.equal(row.pid, activeChild.pid);
    assert.equal(row.waiting, "watch CI checks");

    // A successor MCP server replacing the status file inode must survive the old owner's close().
    writeHarnessSubagentsStatus("agy", convId, {
      ...published,
      mcpPid: process.pid + 1,
      updatedAt: published.updatedAt + 1000,
    });
    await owner.close();
    const retained = readHarnessSubagentsStatus("agy", convId);
    assert.ok(retained !== undefined, "successor status inode must not be deleted on close");
    assert.equal(retained.mcpPid, process.pid + 1);
  },
);
