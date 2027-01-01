import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeTest(
  "clears workingOn on manual session_compact and committed Posthorse explicit reset drafts while preserving automatic compactions",
  async (t) => {
    const root = testDirectory(t, "pi-subagents-2b-");
    const sessionManager = SessionManager.inMemory(root);
    let lifecycle: IntercomLifecycle | undefined;
    const updates: Array<string | undefined> = [];
    let pendingResetReason: "explicit" | "threshold" | undefined;

    const { session, faux, dispose } = await createNativeSessionFixture({
      cwd: root,
      agentDir: root,
      sessionManager,
      configure: (pi) => {
        const lc = new IntercomLifecycle(pi, {
          confirmSend: false,
          sendTimeoutMs: 1000,
          listTimeoutMs: 1000,
          otherDevices: [],
          brokerCommand: process.execPath,
          brokerArgs: [],
        });
        lifecycle = lc;
        const connection = {
          active: null,
          cancelWakes: () => undefined,
          clearTimers: () => undefined,
          refreshGitContext: () => undefined,
          setWorkingOn: (value: string | undefined) => {
            lc.setWorkingOn(value);
            updates.push(value);
          },
          shutdown: async () => undefined,
          start: () => undefined,
          syncIdentity: () => undefined,
          syncModel: () => undefined,
          syncStatus: () => undefined,
        };
        const journal = {
          clearNative: () => undefined,
          consume: () => undefined,
          hasQueued: false,
          prepareReload: () => undefined,
          reconcileConsumed: () => undefined,
          releaseNative: () => undefined,
          reset: () => undefined,
        };
        const delivery = {
          clearTimer: () => undefined,
          drain: async () => undefined,
          flush: () => undefined,
          pause: () => undefined,
          preparing: () => undefined,
          redeliver: async () => undefined,
          reset: () => undefined,
          restoring: undefined,
          resume: () => undefined,
          schedule: () => undefined,
          start: async () => undefined,
        };
        new IntercomSessionEvents(pi, { lifecycle: lc, connection, delivery, journal }).register();
        // Simulate Posthorse's turn_end boundary draft committed via Pi's _commitBoundaryDrafts.
        pi.on("turn_end", () => {
          const reason = pendingResetReason;
          pendingResetReason = undefined;
          if (reason === undefined) {
            return;
          }
          return {
            entries: [
              {
                type: "compaction",
                summary: reason === "explicit" ? "Fresh context." : "Automatic rollover.",
                firstKeptEntryId: null,
                tokensBefore: 1000,
                fromExtension: true,
                details: { posthorse: 1, reason },
              },
            ],
          };
        });
      },
    });
    deferCleanup(t, dispose);
    assert.ok(lifecycle !== undefined);

    const emitCompact = async (event: Partial<SessionCompactEvent>) => {
      await session.extensionRunner.emit({
        type: "session_compact",
        fromExtension: false,
        reason: "threshold",
        willRetry: false,
        compactionEntry: {
          type: "compaction",
          id: "c1",
          parentId: null,
          timestamp: new Date().toISOString(),
          summary: "summary",
          firstKeptEntryId: "e1",
          tokensBefore: 1000,
        },
        ...event,
      });
    };

    lifecycle.setWorkingOn("migrating auth");
    assert.ok(lifecycle.workingOnUpdatedAt !== undefined);

    // Automatic threshold and overflow compactions preserve workingOn.
    await emitCompact({ reason: "threshold" });
    assert.equal(lifecycle.workingOn, "migrating auth");
    await emitCompact({ reason: "overflow", willRetry: true });
    assert.equal(lifecycle.workingOn, "migrating auth");
    assert.equal(updates.length, 0);

    // Manual compaction (/new-context or /compact) clears workingOn and workingOnUpdatedAt.
    await emitCompact({ reason: "manual" });
    assert.equal(lifecycle.workingOn, undefined);
    assert.equal(lifecycle.workingOnUpdatedAt, undefined);
    assert.deepEqual(updates, [undefined]);

    // Committed automatic Posthorse boundary draft preserves workingOn.
    lifecycle.setWorkingOn("ongoing refactor");
    pendingResetReason = "threshold";
    faux.setResponses([fauxAssistantMessage("Continuing after auto rollover.")]);
    await session.prompt("auto rollover turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, "ongoing refactor");
    assert.equal(updates.length, 1);
    const preResetLeaf = sessionManager.getLeafId();
    assert.ok(preResetLeaf !== null);

    // Committed explicit Posthorse boundary draft (model-initiated new_context) clears workingOn.
    pendingResetReason = "explicit";
    faux.setResponses([fauxAssistantMessage("Resetting context.")]);
    await session.prompt("explicit reset turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, undefined);
    assert.equal(lifecycle.workingOnUpdatedAt, undefined);
    assert.deepEqual(updates, [undefined, undefined]);
    const postResetLeaf = sessionManager.getLeafId();
    assert.ok(postResetLeaf !== null);

    // Navigating via /tree from pre-reset history (with a claim published there) into existing
    // history containing an already-committed Posthorse reset preserves the active claim.
    await session.navigateTree(preResetLeaf, { summarize: false });
    lifecycle.setWorkingOn("pre-reset branch task");
    await session.navigateTree(postResetLeaf, { summarize: false });
    assert.equal(lifecycle.workingOn, "pre-reset branch task");

    // A new claim published after the explicit reset persists across subsequent turns.
    lifecycle.setWorkingOn("post-reset task");
    faux.setResponses([fauxAssistantMessage("Working on new task.")]);
    await session.prompt("next task turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, "post-reset task");
    assert.deepEqual(updates, [undefined, undefined]);
  },
);
