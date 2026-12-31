import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { executionCwd, initializeCwd, resolveDelegatedCwd } from "../../src/agent/cwd.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { resolveTargetTrust } from "../../src/agent/launch.ts";
import { Parking } from "../../src/agent/parking.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { readRunState } from "../../src/agent/run-state.ts";
import { enqueue, write } from "../../src/agent/storage.ts";
import registerNativeExecutionCwdOwner from "../fixtures/native-execution-cwd-owner.ts";
import { record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import type { RunsInput } from "../../src/agent/tool-schemas.ts";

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

nodeTest(
  "executeOwnerRuns validates cwd across actions, settled deletion, live guidance, and unadmitted retries before creating successors",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "agent-continue-cwd-"));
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

    const execute = (input: RunsInput) => executeOwnerRuns(ownerCtx(base, owner, parentCwd), input);
    const overrides = [
      ["cwd", { cwd: existingRel }],
      ["model", { model: "google/gemini-4-neon" }],
      ["readOnly", { readOnly: false }],
      ["thinking", { thinking: "high" }],
    ] as const;
    for (const action of ["list", "inspect", "stop"] as const) {
      for (const [field, args] of overrides) {
        await assert.rejects(
          execute({ action, ...(action === "list" ? {} : { id: settledId }), ...args }),
          new RegExp(`${field} is only supported with action: "continue"`),
        );
      }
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

    const steer = (args: Partial<RunsInput>) =>
      execute({ action: "continue", id: liveId, prompt: "Steer the live run.", ...args });
    for (const [field, args] of [
      ["cwd", { cwd: "replacement" }],
      ["cwd", { cwd: "." }],
      overrides[1],
      ["model", { model: "anthropic/claude-sonnet-4-5:high" }],
      ["readOnly", { readOnly: true }],
      overrides[3],
    ] as const) {
      await assert.rejects(
        steer(args),
        new RegExp(`Cannot change ${field} while steering a live child run`),
      );
    }
    await assert.rejects(
      steer({
        cwd: ".",
        model: "google/gemini-4-neon",
        readOnly: true,
        thinking: "high",
        persistent: true,
      }),
      /Cannot change cwd, model, readOnly, thinking, persistent while steering.*Omit these fields/,
    );
    assert.equal(fs.existsSync(path.join(liveDir, "commands")), false);
    const accepted = await steer({
      model: "anthropic/claude-sonnet-4-5",
      readOnly: false,
      thinking: "low",
    });
    assert.equal(record(accepted.details)["receipt"], "guidance");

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

    const retry = (args?: Partial<RunsInput>) =>
      execute({ action: "continue", id: unadmittedId, prompt: saved.prompt, ...args });
    const launchPath = path.join(unadmittedDir, "launch.json");
    write(launchPath, saved);
    const rejectedCwd = /cwd cannot be changed while retrying an unadmitted run/;
    await assert.rejects(retry({ cwd: "." }), rejectedCwd);
    write(launchPath, { ...saved, explicitCwd: true });
    await assert.rejects(retry({ cwd: "replacement" }), rejectedCwd);
    const missing = {
      message: `Run ${unadmittedId} is awaiting native admission but has no matching queued Run command. No retry was launched. Inspect with agent_runs inspect id=${unadmittedId} before delegating new work.`,
    };
    for (const args of [{ cwd: "." }, {}, { model: "anthropic/claude-sonnet-4-5:low" }]) {
      await assert.rejects(retry(args), missing);
    }
    enqueue(base, saved, { action: "run" });
    await assert.rejects(retry({ prompt: "different" }), {
      message: `Run ${unadmittedId} is awaiting native admission with no live actor. The prompt did not match; nothing was sent. Retry with agent_runs continue id=${unadmittedId} without prompt to reuse the saved prompt.`,
    });
    for (const [field, args] of [
      overrides[1],
      ["readOnly", { readOnly: true }],
      overrides[3],
    ] as const) {
      await assert.rejects(
        retry(args),
        new RegExp(`${field} cannot be changed while retrying an unadmitted run`),
      );
    }
    fs.rmSync(parentCwd, { recursive: true });
    await assert.rejects(
      retry(),
      /Saved child working directory does not exist: .*Retrying unadmitted run .* cannot switch cwd; delegate fresh work/,
    );
  },
);

nodeTest(
  "resolveTargetTrust enforces directory-scoped trust for headless and Pi continuation overrides",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "target-trust-"));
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
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "saved-continuation-"));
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
    assert.equal(record(receipt.details)["receipt"], "continuation");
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
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "parking-cwd-override-"));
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
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "init-cwd-"));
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
