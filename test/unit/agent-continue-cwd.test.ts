import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import defaultFs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { executionCwd, initializeCwd, resolveDelegatedCwd } from "../../src/agent/cwd.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import {
  continuationThinkingDiagnostics,
  prepareHeadlessLaunch,
  prepareLaunch,
  resolveTargetTrust,
} from "../../src/agent/launch.ts";
import { Parking } from "../../src/agent/parking.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { readRunState } from "../../src/agent/run-state.ts";
import { enqueue, runDirectory, savedLaunch, successor, write } from "../../src/agent/storage.ts";
import registerNativeExecutionCwdOwner from "../fixtures/native-execution-cwd-owner.ts";
import { record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

nodeTest("missing delegate cwd suggests directories beside the first missing component", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-cwd-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["feature", "features", "a", "b", "c", "d", "e", "f", "g", "nested"]) {
    fs.mkdirSync(path.join(root, name));
  }
  fs.writeFileSync(path.join(root, "featur"), "");
  assert.throws(
    () => resolveDelegatedCwd(root, path.join("featre", "nested")),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal("code" in error && error.code, "ENOENT");
      assert.ok(
        error.message.startsWith(
          `Delegation working directory does not exist: ${path.join(root, "featre", "nested")}.`,
        ),
      );
      assert.ok(error.message.includes(`Nearest directory: ${root}.`));
      const names = error.message.split("Nearby directories: ")[1]?.split(", ");
      assert.ok(names);
      assert.deepEqual(names.slice(0, 2), ["feature", "features"]);
      assert.equal(names.length, 6);
      return true;
    },
  );
  assert.throws(() => resolveDelegatedCwd(root, "feature/missing"), {
    message: `Delegation working directory does not exist: ${path.join(root, "feature", "missing")}. Nearest directory: ${path.join(root, "feature")}.`,
  });
});

function buildLaunch(options: {
  readonly id: string;
  readonly rootId?: string;
  readonly predecessor?: string;
  readonly owner: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionFile: string;
  readonly sessionId?: string;
}): Launch {
  return {
    version: 1,
    id: options.id,
    rootId: options.rootId ?? options.id,
    ...(options.predecessor !== undefined ? { predecessor: options.predecessor } : {}),
    owner: options.owner,
    cwd: options.cwd,
    agentDir: options.agentDir,
    sdk: options.agentDir,
    entry: path.join(options.agentDir, "entry.js"),
    sessionFile: options.sessionFile,
    sessionId: options.sessionId ?? `sess-${options.id}`,
    prompt: `Task ${options.id}`,
    context: "fresh",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    thinking: "low",
    trusted: true,
    createdAt: 1000,
  };
}

function ownerCtx(base: string, owner: string, currentCwd: string) {
  return {
    base,
    owner,
    shutdown: new AbortController().signal,
    executionCwd: () => currentCwd,
    scanCompletions: () => undefined,
    report: () => undefined,
  };
}

nodeTest("a successor preserves known launch fields without copying retired metadata", () => {
  using fixture = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "successor-launch-"));
  const base = fixture.path;
  const launch: Launch = {
    ...buildLaunch({
      id: "run-old",
      owner: "owner",
      cwd: base,
      agentDir: base,
      sessionFile: path.join(base, "child.jsonl"),
    }),
    sdk: packageRoot(),
    context: "fork",
    forkParentEntryId: null,
    name: "Historical child",
    persistent: false,
  };
  const retired = {
    overseer: { enabled: true },
    ownerContext: "Old owner context",
    standingRules: "Old standing rules",
  };
  write(path.join(runDirectory(base, launch.id), "launch.json"), { ...launch, ...retired });
  const next = successor(base, savedLaunch(base, launch.id, launch.owner), "Follow up");
  assert.ok(next);
  const saved = record(
    JSON.parse(fs.readFileSync(path.join(runDirectory(base, next.id), "launch.json"), "utf8")),
  );
  for (const key of Object.keys(retired)) {
    assert.equal(Object.hasOwn(saved, key), false, `${key} must not be copied`);
  }
  assert.equal(saved.name, "Historical child");
  assert.equal(saved.forkParentEntryId, null);
  assert.equal(saved.persistent, false);
  assert.equal(saved.predecessor, launch.id);
  assert.equal(saved.prompt, "Follow up");
});

nodeTest(
  "executeOwnerRuns validates cwd across actions, settled deletion, live guidance, and unadmitted retries before creating successors",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "agent-continue-cwd-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const base = path.join(root, "runs");
    const owner = "owner-1";
    const originalCwd = path.join(root, "worktree-deleted");
    const parentCwd = path.join(root, "parent-cwd");
    const existingRel = path.join(parentCwd, "replacement");
    const regularFile = path.join(root, "not-a-dir");
    fs.mkdirSync(originalCwd, { recursive: true });
    fs.mkdirSync(existingRel, { recursive: true });
    fs.writeFileSync(regularFile, "file");

    const settledId = "run-settled";
    const settledDir = path.join(base, settledId);
    fs.mkdirSync(settledDir, { recursive: true });
    const sessionFile = path.join(settledDir, "child.jsonl");
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: originalCwd })}\n`,
    );
    const launch = buildLaunch({
      id: settledId,
      owner,
      cwd: originalCwd,
      agentDir: root,
      sessionFile,
      sessionId: "sess-1",
    });
    write(path.join(settledDir, "launch.json"), launch);
    const result: Result = { id: settledId, owner, status: "completed", endedAt: 2000 };
    write(path.join(settledDir, "result.json"), result);

    for (const action of ["list", "inspect", "stop"] as const) {
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action,
            ...(action === "list" ? {} : { id: settledId }),
            cwd: existingRel,
          }),
        /cwd is only supported with action: "continue"/,
      );
    }

    // Delete the original worktree and verify continue fails BEFORE creating any successor files.
    fs.rmSync(originalCwd, { recursive: true, force: true });
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: settledId,
          prompt: "Resume without cwd",
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(originalCwd) &&
        error.message.includes('agent_runs({ action: "continue", id, prompt, cwd })') &&
        !error.message.includes(process.execPath),
    );
    assert.equal(fs.existsSync(path.join(settledDir, "successor.json")), false);
    assert.deepEqual(fs.readdirSync(base), [settledId]);

    // Invalid cwd override (missing or file) also fails before creating a successor.
    for (const badCwd of ["missing-rel", regularFile]) {
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action: "continue",
            id: settledId,
            prompt: "Resume with invalid cwd",
            cwd: badCwd,
          }),
        /Continuation working directory (?:does not exist|is not a directory)/,
      );
      assert.equal(fs.existsSync(path.join(settledDir, "successor.json")), false);
      assert.deepEqual(fs.readdirSync(base), [settledId]);
    }

    // The child can be in another checkout even when cwd matches the launch path.
    const liveId = "run-live";
    const liveDir = path.join(base, liveId);
    fs.mkdirSync(path.join(liveDir, "admissions"), { recursive: true });
    fs.mkdirSync(path.join(liveDir, "actor.lock"), { recursive: true });
    const liveSessionFile = path.join(liveDir, "live.jsonl");
    fs.writeFileSync(liveSessionFile, "");
    write(
      path.join(liveDir, "launch.json"),
      buildLaunch({
        id: liveId,
        owner,
        cwd: parentCwd,
        agentDir: root,
        sessionFile: liveSessionFile,
      }),
    );
    write(path.join(liveDir, "admissions", `${liveId}.json`), {
      id: liveId,
      action: "run",
      runId: liveId,
      state: "accepted",
      at: 1001,
    });
    write(path.join(liveDir, "actor.lock", "process.json"), {
      ...ownIdentity(process.pid),
      token: "live-token",
    });

    for (const cwd of ["replacement", "."]) {
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action: "continue",
            id: liveId,
            prompt: "Steer with cwd",
            cwd,
          }),
        /Cannot change cwd while steering a live child run/,
      );
    }

    // Retry can repeat an explicit reset but cannot add one to an existing launch.
    const unadmittedId = "run-unadmitted";
    const unadmittedDir = path.join(base, unadmittedId);
    fs.mkdirSync(path.join(unadmittedDir, "commands"), { recursive: true });
    const unadmittedSession = path.join(unadmittedDir, "child.jsonl");
    fs.writeFileSync(unadmittedSession, "");
    const saved = buildLaunch({
      id: unadmittedId,
      owner,
      cwd: parentCwd,
      agentDir: root,
      sessionFile: unadmittedSession,
    });
    const retry = (cwd?: string) =>
      executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
        action: "continue",
        id: unadmittedId,
        prompt: saved.prompt,
        ...(cwd !== undefined ? { cwd } : {}),
      });
    const launchPath = path.join(unadmittedDir, "launch.json");
    write(launchPath, saved);
    const rejectedCwd = /cwd cannot be changed while retrying an unadmitted run/;
    await assert.rejects(() => retry("."), rejectedCwd);
    write(launchPath, { ...saved, explicitCwd: true });
    await assert.rejects(() => retry("replacement"), rejectedCwd);
    // Both forms retain the saved reset and reach the missing-command check.
    const missing = {
      message: `Run ${unadmittedId} is awaiting native admission but has no matching queued Run command. No retry was launched. Inspect with agent_runs inspect id=${unadmittedId} before delegating new work.`,
    };
    await assert.rejects(() => retry("."), missing);
    await assert.rejects(() => retry(), missing);
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: unadmittedId,
          prompt: saved.prompt,
          model: "anthropic/claude-sonnet-4-5:low",
        }),
      missing,
    );
    enqueue(base, saved, { action: "run" });
    await assert.rejects(
      executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
        action: "continue",
        id: unadmittedId,
        prompt: "different",
      }),
      {
        message: `Run ${unadmittedId} is awaiting native admission with no live actor. The prompt did not match; nothing was sent. Retry with agent_runs continue id=${unadmittedId} without prompt to reuse the saved prompt.`,
      },
    );
    fs.rmSync(parentCwd, { recursive: true });
    await assert.rejects(
      () => retry(),
      /Saved child working directory does not exist: .*Retrying unadmitted run .* cannot switch cwd; delegate fresh work/,
    );
    fs.mkdirSync(parentCwd);

    // readOnly and thinking are rejected on non-continue actions, live steering mutations, and unadmitted retries.
    for (const action of ["list", "inspect", "stop"] as const) {
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action,
            ...(action === "list" ? {} : { id: settledId }),
            model: "google/gemini-4-neon",
          }),
        /model is only supported with action: "continue"/,
      );
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action,
            ...(action === "list" ? {} : { id: settledId }),
            readOnly: false,
          }),
        /readOnly is only supported with action: "continue"/,
      );
      await assert.rejects(
        () =>
          executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
            action,
            ...(action === "list" ? {} : { id: settledId }),
            thinking: "high",
          }),
        /thinking is only supported with action: "continue"/,
      );
    }
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: liveId,
          prompt: "Steer with changed model",
          model: "google/gemini-4-neon",
        }),
      /Cannot change model while steering a live child run/,
    );
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: liveId,
          prompt: "Steer with model suffix",
          model: "anthropic/claude-sonnet-4-5:high",
        }),
      /Cannot change model while steering a live child run/,
    );
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: liveId,
          prompt: "Steer with changed readOnly",
          readOnly: true,
        }),
      /Cannot change readOnly while steering a live child run/,
    );
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: liveId,
          prompt: "Steer with changed thinking",
          thinking: "high",
        }),
      /Cannot change thinking while steering a live child run/,
    );
    await assert.rejects(
      executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
        action: "continue",
        id: liveId,
        prompt: "Do not enqueue",
        cwd: ".",
        model: "google/gemini-4-neon",
        readOnly: true,
        thinking: "high",
        persistent: true,
      }),
      /Cannot change cwd, model, readOnly, thinking, persistent while steering.*Omit these fields/,
    );
    const sameOverridesSteer = await executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
      action: "continue",
      id: liveId,
      prompt: "Steer with matching readOnly and thinking",
      model: "anthropic/claude-sonnet-4-5",
      readOnly: false,
      thinking: "low",
    });
    assert.notEqual(sameOverridesSteer.isError, true);
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: unadmittedId,
          prompt: `Task ${unadmittedId}`,
          model: "google/gemini-4-neon",
        }),
      /model cannot be changed while retrying an unadmitted run/,
    );
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: unadmittedId,
          prompt: `Task ${unadmittedId}`,
          readOnly: true,
        }),
      /readOnly cannot be changed while retrying an unadmitted run/,
    );
    await assert.rejects(
      () =>
        executeOwnerRuns(ownerCtx(base, owner, parentCwd), {
          action: "continue",
          id: unadmittedId,
          prompt: `Task ${unadmittedId}`,
          thinking: "high",
        }),
      /thinking cannot be changed while retrying an unadmitted run/,
    );
  },
);

nodeTest(
  "resolveTargetTrust enforces directory-scoped trust for headless and Pi continuation overrides",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "target-trust-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const agentDir = path.join(root, "agent");
    const parentCwd = path.join(root, "parent");
    const untrustedDir = path.join(root, "untrusted");
    const rememberedDir = path.join(root, "remembered");
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(parentCwd, { recursive: true });
    fs.mkdirSync(path.join(untrustedDir, ".pi", "extensions"), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedDir, ".pi", "extensions", "sentinel.js"),
      "export default function () {}\n",
    );
    fs.mkdirSync(path.join(rememberedDir, ".pi", "extensions"), { recursive: true });
    fs.writeFileSync(
      path.join(rememberedDir, ".pi", "extensions", "sentinel.js"),
      "export default function () {}\n",
    );
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultProjectTrust: "ask" }),
    );
    new ProjectTrustStore(agentDir).set(rememberedDir, true);

    const sdk = await loadSDK(packageRoot());
    // Headless (Agy MCP) owner: no context
    assert.equal(resolveTargetTrust(sdk, untrustedDir, agentDir), false);
    assert.equal(resolveTargetTrust(sdk, rememberedDir, agentDir), true);
    assert.equal(resolveTargetTrust(sdk, plainDir, agentDir), true);

    // Pi owner context: honors context trust only for matching context.cwd
    const trustedContext = { cwd: parentCwd, isProjectTrusted: () => true };
    assert.equal(resolveTargetTrust(sdk, parentCwd, agentDir, trustedContext), true);
    assert.equal(resolveTargetTrust(sdk, untrustedDir, agentDir, trustedContext), false);
    assert.equal(resolveTargetTrust(sdk, rememberedDir, agentDir, trustedContext), true);
  },
);

nodeTest(
  "retry guidance resumes a published unadmitted continuation with its saved prompt",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "saved-continuation-"));
    const owner = "parent";
    const base = path.join(root, "runs", owner);
    const dir = path.join(base, "previous");
    const manager = SessionManager.create(root, dir);
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile !== undefined);
    const previous = buildLaunch({
      id: "previous",
      owner,
      cwd: root,
      agentDir: root,
      sessionFile,
      sessionId: manager.getSessionId(),
    });
    const next: Launch = {
      ...previous,
      id: "next",
      predecessor: previous.id,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      provider: "fixture",
      model: "offline",
      thinking: "off",
      prompt: "Reuse this exact saved prompt.",
    };
    const attachment = path.join(base, "attachment.json");
    const lease = { ...ownIdentity(), generation: "retry-test" };
    t.after(async () => {
      try {
        write(attachment, { ...lease, attached: false });
        await waitFor(
          () =>
            !fs.existsSync(path.join(dir, "actor.lock")) ||
            fs.readdirSync(dir).some((name) => name.startsWith("exit-")),
          "the retry actor to exit",
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
    write(sessionFile, manager.getHeader());
    write(path.join(dir, "launch.json"), previous);
    write(path.join(dir, "result.json"), {
      id: previous.id,
      owner,
      status: "completed",
      endedAt: 1001,
    });
    write(path.join(dir, "successor.json"), { id: next.id });
    write(path.join(base, next.id, "launch.json"), next);
    write(attachment, { ...lease, attached: true });
    fs.mkdirSync(path.join(root, "extensions"));
    fs.writeFileSync(
      path.join(root, "extensions", "offline.js"),
      `
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  const fixture = fauxProvider({ provider: "fixture", models: [{ id: "offline", reasoning: false }] });
  fixture.setResponses([fauxAssistantMessage("Continued with the saved prompt.")]);
  pi.registerProvider(fixture.provider);
}
`,
    );
    const ctx = ownerCtx(base, owner, root);
    const request = { action: "continue", id: next.id } as const;
    const receipt = await executeOwnerRuns(ctx, request);
    assert.equal(record(receipt.details).receipt, "continuation");
    const log = path.join(dir, "runner.log");
    try {
      await waitFor(
        () => readRunState(base, next).kind === "settled",
        "the saved continuation to settle",
      );
    } catch (error) {
      throw new Error(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "Runner did not log", {
        cause: error,
      });
    }
    const settled = readRunState(base, next);
    assert.ok(settled.kind === "settled");
    assert.equal(settled.result.status, "completed", settled.result.error);
    assert.match(fs.readFileSync(sessionFile, "utf8"), /Reuse this exact saved prompt\./u);
  },
);

nodeTest(
  "retry preflight and Parking.open skip a pending move's obsolete parked state until adoption",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "parking-cwd-override-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const base = path.join(root, "runs");
    const runId = "run-root";
    const nextId = "run-next";
    const dir = path.join(base, runId);
    const oldCwd = path.join(root, "old-cwd");
    const newCwd = path.join(root, "new-cwd");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(newCwd, { recursive: true });

    const sessionFile = path.join(dir, "child.jsonl");
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-parked", timestamp: "2026-01-01T00:00:00.000Z", cwd: oldCwd })}\n`,
    );
    const prevLaunch = buildLaunch({
      id: runId,
      owner: "owner-1",
      cwd: oldCwd,
      agentDir: root,
      sessionFile,
      sessionId: "sess-parked",
    });
    const nextLaunch = buildLaunch({
      id: nextId,
      rootId: runId,
      predecessor: runId,
      owner: "owner-1",
      cwd: newCwd,
      agentDir: root,
      sessionFile,
      sessionId: "sess-parked",
    });
    write(path.join(dir, "launch.json"), prevLaunch);
    nextLaunch.sdk = packageRoot();
    nextLaunch.entry = runtimeEntry();
    nextLaunch.persistent = true;
    nextLaunch.provider = "missing-in-new-project";
    write(path.join(base, nextId, "launch.json"), nextLaunch);

    const stateFile = path.join(fs.realpathSync(dir), "working-old-token.json");
    const stateBytes = Buffer.from(
      JSON.stringify({
        header: { type: "session", version: 3, id: "sess-parked", cwd: oldCwd },
        sessionFile,
        leafId: null,
        entries: [],
      }),
    );
    fs.writeFileSync(stateFile, stateBytes);
    write(path.join(dir, "parked.json"), {
      token: "old-token",
      cwd: oldCwd,
      state: stateFile,
      digest: createHash("sha256").update(stateBytes).digest("hex"),
      sessionId: "sess-parked",
      leafId: null,
    });

    const sdk = await loadSDK(packageRoot());
    // A failed spawn left the pending command and the old, deliberately unusable
    // snapshot intact. Retry must reach the new project's model registry.
    enqueue(base, nextLaunch, { action: "run" });
    await assert.rejects(
      executeOwnerRuns(ownerCtx(base, nextLaunch.owner, newCwd), {
        action: "continue",
        id: nextId,
        prompt: nextLaunch.prompt,
      }),
      /Saved model missing-in-new-project\/claude-sonnet-4-5 is unavailable/,
    );
    let openWorkingCalled = false;
    const parking = new Parking(base, nextLaunch, "new-token", {
      ...sdk,
      readWorkingSession: () => {
        throw new Error("should not read obsolete parked state when cwd changed");
      },
      openWorkingSession: () => {
        openWorkingCalled = true;
        return SessionManager.inMemory(oldCwd);
      },
    });
    const manager = parking.open();
    assert.equal(openWorkingCalled, false);
    assert.equal(manager.getCwd(), newCwd);
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), true);

    parking.adopt();
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), false);
    assert.equal(fs.existsSync(stateFile), false);

    // Non-root successors must still enforce strict predecessor existence and ownership validation.
    const orphanSuccessor = buildLaunch({
      id: "run-orphan",
      rootId: runId,
      predecessor: "missing-predecessor",
      owner: "owner-1",
      cwd: newCwd,
      agentDir: root,
      sessionFile,
      sessionId: "sess-parked",
    });
    assert.throws(
      () => new Parking(base, orphanSuccessor, "orphan-token", sdk).open(),
      /Missing saved launch or foreign run owner/,
    );
    const foreignSuccessor = buildLaunch({
      id: "run-foreign",
      rootId: runId,
      predecessor: runId,
      owner: "foreign-owner",
      cwd: newCwd,
      agentDir: root,
      sessionFile,
      sessionId: "sess-parked",
    });
    assert.throws(
      () => new Parking(base, foreignSuccessor, "foreign-token", sdk).open(),
      /Missing saved launch or foreign run owner/,
    );
  },
);

nodeTest(
  "initializeCwd preserves selection when marker matches and re-initializes when target cwd changes",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "init-cwd-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const oldCwd = path.join(root, "old-wt");
    const newCwd = path.join(root, "new-wt");
    const childSelected = path.join(root, "child-selected");
    const dir = path.join(root, "run-dir");
    fs.mkdirSync(oldCwd, { recursive: true });
    fs.mkdirSync(newCwd, { recursive: true });
    fs.mkdirSync(childSelected, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });

    const initialManager = SessionManager.create(oldCwd, dir);
    const recordedFile = initialManager.getSessionFile();
    assert.ok(recordedFile !== undefined);
    const native1 = await createNativeSessionFixture({
      cwd: oldCwd,
      agentDir: root,
      sessionManager: initialManager,
      configure: registerNativeExecutionCwdOwner,
    });
    initializeCwd(native1.pi, native1.context, oldCwd, dir);
    assert.equal(
      fs.realpathSync(executionCwd(native1.pi, native1.context)),
      fs.realpathSync(oldCwd),
    );

    // Child calls change_dir to childSelected, persisting the selection in its journal.
    native1.pi.events.emit("pi-change-working-dir:set-execution-cwd", {
      sessionManager: native1.context.sessionManager,
      path: childSelected,
    });
    await native1.session.prompt("Flush custom cwd entry to journal");
    assert.equal(
      fs.realpathSync(executionCwd(native1.pi, native1.context)),
      fs.realpathSync(childSelected),
    );
    await native1.dispose();

    // Continuing WITHOUT changing launch cwd preserves childSelected.
    const reopenedSame = SessionManager.open(recordedFile, dir, oldCwd);
    const native2 = await createNativeSessionFixture({
      cwd: oldCwd,
      agentDir: root,
      sessionManager: reopenedSame,
      configure: registerNativeExecutionCwdOwner,
    });
    initializeCwd(native2.pi, native2.context, oldCwd, dir);
    assert.equal(
      fs.realpathSync(executionCwd(native2.pi, native2.context)),
      fs.realpathSync(childSelected),
    );
    await native2.dispose();

    // Delete oldCwd and continue WITH cwd overridden to newCwd: must re-initialize to newCwd!
    fs.rmSync(oldCwd, { recursive: true, force: true });
    const reopenedOverride = SessionManager.open(recordedFile, dir, newCwd);
    const native3 = await createNativeSessionFixture({
      cwd: newCwd,
      agentDir: root,
      sessionManager: reopenedOverride,
      configure: registerNativeExecutionCwdOwner,
    });
    t.after(() => native3.dispose());
    initializeCwd(native3.pi, native3.context, newCwd, dir);
    assert.equal(
      fs.realpathSync(executionCwd(native3.pi, native3.context)),
      fs.realpathSync(newCwd),
    );
  },
);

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
  "prepareLaunch fails fast on aborted signal or unknown forkEntryId before preflight, fsyncs sessionFile before launch.json, and cleans up failed directories",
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
    const originalFsync = defaultFs.fsyncSync;
    const syncedInodes: number[] = [];
    const fsyncSpy = t.mock.method(defaultFs, "fsyncSync", (fd: number) => {
      originalFsync.call(defaultFs, fd);
      syncedInodes.push(fs.fstatSync(fd).ino);
    });
    syncBuiltinESMExports();
    t.after(() => {
      fsyncSpy.mock.restore();
      syncBuiltinESMExports();
    });

    const launch = await prepareLaunch({
      input: { prompt: "Durable session" },
      context: native.context,
      owner: manager.getSessionId(),
      base,
      agentDir: root,
      executionCwd: root,
      thinking: "off",
    });
    const sessionIno = fs.statSync(launch.sessionFile).ino;
    const launchJsonIno = fs.statSync(path.join(runDirectory(base, launch.id), "launch.json")).ino;
    const sessionSyncIdx = syncedInodes.indexOf(sessionIno);
    const launchSyncIdx = syncedInodes.indexOf(launchJsonIno);
    assert.notEqual(sessionSyncIdx, -1, "sessionFile must be fsynced");
    assert.notEqual(launchSyncIdx, -1, "launch.json must be fsynced");
    assert.ok(sessionSyncIdx < launchSyncIdx, "sessionFile must be fsynced before launch.json");

    // 4) Failure after mkdirSync removes the newly created run directory for both prepareLaunch and prepareHeadlessLaunch.
    const failBase = path.join(root, "fail-runs");
    fs.mkdirSync(failBase, { recursive: true });
    fsyncSpy.mock.restore();
    const failingFsync = t.mock.method(defaultFs, "fsyncSync", () => {
      throw Object.assign(new Error("simulated fsync EIO"), { code: "EIO" });
    });
    syncBuiltinESMExports();
    t.after(() => {
      failingFsync.mock.restore();
      syncBuiltinESMExports();
    });

    await assert.rejects(
      prepareLaunch({
        input: { prompt: "Will fail on fsync" },
        context: native.context,
        owner: manager.getSessionId(),
        base: failBase,
        agentDir: root,
        executionCwd: root,
        thinking: "off",
      }),
      { code: "EIO" },
    );
    assert.deepEqual(
      fs.readdirSync(failBase),
      [],
      "prepareLaunch must remove newly created directory on failure",
    );

    // Also verify prepareHeadlessLaunch cleans up its newly created directory on failure.
    const extDir = path.join(root, "headless-agent", "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "faux.js"),
      `import { fauxProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const model = fauxProvider();
  pi.registerProvider(model.provider);
}
`,
    );
    await assert.rejects(
      prepareHeadlessLaunch({
        input: { prompt: "Headless will fail on fsync" },
        owner: "headless-owner",
        base: failBase,
        agentDir: path.join(root, "headless-agent"),
        executionCwd: root,
      }),
      { code: "EIO" },
    );
    assert.deepEqual(
      fs.readdirSync(failBase),
      [],
      "prepareHeadlessLaunch must remove newly created directory on failure",
    );
  },
);
