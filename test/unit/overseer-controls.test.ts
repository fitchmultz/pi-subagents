import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createCodemodeExtension,
  SessionManager,
  type AgentSession,
  type ExtensionFactory,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import {
  commandSchema,
  escalationResolutionSchema,
  overseerLiveContextSchema,
  overseerLiveStateSchema,
  type Escalation,
  type Launch,
} from "../../src/agent/contracts.ts";
import { rememberSDK } from "../../src/agent/host.ts";
import agents from "../../src/agent/index.ts";
import { deliver, notifications, settle } from "../../src/agent/notifications.ts";
import {
  captureOwnerBranchContext,
  captureOwnerContext,
  OVERSEER_ENTRY_TYPE,
  OVERSEER_GLOBAL_STATE_FILE,
  OverseerController,
  overseerFromSettings,
  readGlobalOverseerEnabled,
  readGlobalOverseerEnabledAt,
  writeGlobalOverseerEnabled,
} from "../../src/agent/overseer.ts";
import { EscalationPause, readEscalation } from "../../src/agent/overseer-pause.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { escalationReceipts, noteReceipts } from "../../src/agent/receipts.ts";
import { executeOwnerRuns, type OwnerRunContext } from "../../src/agent/run-controls.ts";
import { ownerDirectory, read, runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, readJson, record, records, text, textAt } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const reviewer = "openai/gpt-6-luna:medium";
const alternate = "google/gemini-4-hydrogen:medium";

nodeTest("Overseer precedence is CLI flag, global override, Pi settings, then off", () => {
  const off = { subagents: { overseer: { enabled: false } } };
  const on = { subagents: { overseer: { enabled: true } } };
  assert.equal(overseerFromSettings(off, true, false).enabled, true);
  assert.equal(overseerFromSettings(off, false, true).enabled, true);
  assert.equal(overseerFromSettings(on, false, false).enabled, false);
  assert.equal(overseerFromSettings(on, false, undefined).enabled, true);
  assert.equal(overseerFromSettings(off, false, undefined).enabled, false);
  assert.equal(overseerFromSettings(undefined).enabled, false);
});

nodeTest(
  "--overseer enables a disabled configuration; reviewer takes precedence over legacy judge",
  () => {
    const settings = { subagents: { overseer: { enabled: false, reviewer } } };
    assert.equal(overseerFromSettings(settings).enabled, false);
    const forced = overseerFromSettings(settings, true);
    assert.equal(forced.enabled, true);
    assert.equal(forced.judge, reviewer);
    assert.equal(
      overseerFromSettings({ subagents: { overseer: { judge: alternate } } }).judge,
      alternate,
    );
    assert.equal(
      overseerFromSettings({ subagents: { overseer: { reviewer, judge: alternate } } }).judge,
      reviewer,
    );
  },
);

function ownerSession() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-owner-"));
  return { base, manager: SessionManager.create(base, path.join(base, "sessions")) };
}

function isolatedProfile(t: TestContext) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-profile-"));
  // Official Pi resolves the profile from the environment, Fitch Pi from the session.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  return { agentDir, file: path.join(agentDir, "subagents-overseer.json") };
}

nodeTest("global Overseer storage distinguishes off from missing, reset and invalid data", (t) => {
  const { agentDir, file } = isolatedProfile(t);
  assert.equal(readGlobalOverseerEnabled(agentDir), undefined);
  writeGlobalOverseerEnabled(agentDir, undefined);
  assert.equal(fs.existsSync(file), false);
  for (const enabled of [true, false]) {
    writeGlobalOverseerEnabled(agentDir, enabled);
    assert.equal(record(readJson(file)).enabled, enabled);
    assert.equal(readGlobalOverseerEnabled(agentDir), enabled);
  }
  writeGlobalOverseerEnabled(agentDir, undefined);
  const reset = record(readJson(file));
  assert.equal(Object.hasOwn(reset, "enabled"), false);
  assert.deepEqual(
    records(reset.history).map((entry) => entry.enabled),
    [true, false, null],
  );
  assert.equal(readGlobalOverseerEnabled(agentDir), undefined);
  for (const invalid of ['{"enabled":', '{"version":1,"enabled":"false","updatedAt":1}']) {
    fs.writeFileSync(file, invalid);
    assert.equal(readGlobalOverseerEnabled(agentDir), undefined);
  }
});

nodeTest("global history resolves the default at session creation, including after reset", (t) => {
  const { agentDir, file } = isolatedProfile(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  writeGlobalOverseerEnabled(agentDir, true);
  t.mock.timers.tick(1000);
  writeGlobalOverseerEnabled(agentDir, false);
  t.mock.timers.tick(1000);
  writeGlobalOverseerEnabled(agentDir, undefined);
  assert.deepEqual(record(readJson(file)).history, [
    { at: 1000, enabled: true },
    { at: 2000, enabled: false },
    { at: 3000, enabled: null },
  ]);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 999), undefined);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 1500), true);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 2000), false);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 2500), false);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 3001), undefined);
});

nodeTest("reset appends to full global history without evicting earlier toggles", (t) => {
  const { agentDir, file } = isolatedProfile(t);
  const history = Array.from({ length: 65 }, (_, i) => ({ at: i + 1, enabled: i % 2 === 0 }));
  write(file, { version: 1, enabled: false, updatedAt: 65, history });
  t.mock.timers.enable({ apis: ["Date"], now: 66 });
  writeGlobalOverseerEnabled(agentDir, undefined);
  assert.deepEqual(record(readJson(file)).history, [...history, { at: 66, enabled: null }]);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 1), true);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, 66), undefined);
});

nodeTest("session shutdown releases cached baselines except on reload", async (t) => {
  const baselines = (
    globalThis as typeof globalThis & {
      [key: symbol]: Map<string, boolean | undefined> | undefined;
    }
  )[Symbol.for("pi-subagents.overseer-session-baseline")];
  assert.ok(baselines);
  const { session, manager } = await startController(t, true);
  const sessionId = manager.getSessionId();
  await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
  assert.equal(baselines.has(sessionId), true);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  assert.equal(baselines.has(sessionId), true);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(baselines.has(sessionId), false);
});

async function startController(
  t: TestContext,
  enabled = true,
  configure?: ExtensionFactory,
  fixture?: {
    base: string;
    manager: SessionManager;
    event?: SessionStartEvent & { restoredFromWorkingSession?: true };
    model?: string;
    reviewer?: string | undefined;
    shadowJudge?: string;
  },
) {
  const { base, manager } = fixture ?? ownerSession();
  const configuredReviewer = fixture && "reviewer" in fixture ? fixture.reviewer : reviewer;
  let controller: OverseerController | undefined;
  const native = await createNativeSessionFixture({
    cwd: manager.getCwd(),
    agentDir: process.env.PI_CODING_AGENT_DIR ?? base,
    sessionManager: manager,
    // The first dispatch must be the restore event, not an automatic startup
    // that has already cached this session ID and overwritten its owner state.
    bindExtensions: fixture?.event === undefined,
    settings: {
      subagents: {
        overseer: {
          enabled,
          shadowJudge: fixture?.shadowJudge,
          ...(fixture?.model === undefined ? {} : { model: fixture.model }),
          ...(configuredReviewer === undefined ? {} : { reviewer: configuredReviewer }),
        },
      },
    },
    configure: async (pi) => {
      await configure?.(pi);
      controller = new OverseerController(pi, () => base);
      controller.register();
    },
  });
  t.after(async () => {
    await native.dispose();
    if (fixture === undefined) {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  assert.ok(controller);
  if (fixture?.event !== undefined) {
    await native.session.extensionRunner.emit(fixture.event);
  }
  return { base, manager, controller, session: native.session, faux: native.faux };
}

type Owner = Awaited<ReturnType<typeof startController>>;

function checkEnabled({ base, controller }: Owner, enabled: boolean) {
  assert.equal(controller.current.enabled, enabled);
  assert.equal(read(path.join(base, "overseer.json"), overseerLiveStateSchema)?.enabled, enabled);
}

async function checkNotice(
  t: TestContext,
  session: AgentSession,
  args: string,
  expected: RegExp,
  level: "info" | "warning" | "error" = "info",
) {
  const notify = t.mock.method(session.extensionRunner.getUIContext(), "notify");
  try {
    await session.prompt(`/overseer ${args}`);
    assert.equal(notify.mock.callCount(), 1, args);
    const call = notify.mock.calls[0];
    assert.ok(call);
    assert.equal(call.arguments[1], level);
    assert.match(call.arguments[0], expected);
  } finally {
    notify.mock.restore();
  }
}

async function checkAcrossTreeAndReload(owner: Owner, enabled: boolean) {
  const { session, manager } = owner;
  await session.prompt("Shared history.");
  const root = manager.getLeafId();
  assert.ok(root !== null);
  await session.prompt("Another turn.");
  assert.notEqual(manager.getLeafId(), root);
  await session.navigateTree(root, { summarize: false });
  assert.equal(manager.getLeafId(), root);
  checkEnabled(owner, enabled);
  await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
  checkEnabled(owner, enabled);
}

nodeTest(
  "global on and off affect only new sessions, never active owners, /tree or /reload",
  async (t) => {
    const { file } = isolatedProfile(t);
    const a = await startController(t, false);
    const b = await startController(t, false);
    checkEnabled(a, false);
    checkEnabled(b, false);
    const initialA = a.manager.getEntryCount();
    await checkNotice(
      t,
      a.session,
      "global on",
      /Global overseer default: on .*new sessions only; this session stays off/u,
    );
    assert.equal(record(readJson(file)).enabled, true);
    assert.equal(a.manager.getEntryCount(), initialA);
    checkEnabled(a, false);
    checkEnabled(b, false);
    await checkAcrossTreeAndReload(b, false);

    a.manager.newSession();
    await a.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    checkEnabled(a, true);
    const c = await startController(t, false);
    checkEnabled(c, true);
    const initialC = c.manager.getEntryCount();
    await checkNotice(
      t,
      c.session,
      "global off",
      /Global overseer default: off .*new sessions only; this session stays on/u,
    );
    assert.equal(record(readJson(file)).enabled, false);
    assert.equal(c.manager.getEntryCount(), initialC);
    checkEnabled(c, true);
    await checkAcrossTreeAndReload(c, true);
    checkEnabled(a, true);
    const d = await startController(t, false);
    checkEnabled(d, false);
  },
);

function durableOwner(agentDir: string) {
  const manager = SessionManager.create(agentDir, path.join(agentDir, "sessions"));
  const base = ownerDirectory(agentDir, manager.getSessionId());
  fs.mkdirSync(base, { recursive: true });
  return { manager, base };
}

function clearGlobalHistory(t: TestContext, agentDir: string, next: boolean) {
  const before = Date.now();
  t.mock.timers.tick(10);
  // Replace global state without historical entries so only a persisted owner
  // baseline can distinguish the session's original global default.
  write(path.join(agentDir, OVERSEER_GLOBAL_STATE_FILE), {
    version: 1,
    enabled: next,
    updatedAt: Date.now(),
  });
  assert.equal(readGlobalOverseerEnabled(agentDir), next);
  assert.equal(readGlobalOverseerEnabledAt(agentDir, before), undefined);
}

for (const [label, event] of [
  ["cross-process /resume", { type: "session_start", reason: "resume" }],
  ["cold pi --resume", { type: "session_start", reason: "startup" }],
  [
    "managed /restart",
    { type: "session_start", reason: "startup", restoredFromWorkingSession: true },
  ],
] as const) {
  nodeTest(
    `${label} restores the saved baseline, never the previous branch's live enabled value`,
    async (t) => {
      const { agentDir } = isolatedProfile(t);
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const journal = (
        historical: boolean | undefined,
        live?: { enabled: boolean; baselineGlobalEnabled?: boolean | null },
      ) => {
        writeGlobalOverseerEnabled(agentDir, historical);
        t.mock.timers.tick(10);
        // No controller has seen this ID. Only the journal and optional live
        // owner file survive, just as they would in a different Pi process.
        const { manager: original, base } = durableOwner(agentDir);
        const file = original.getSessionFile();
        assert.ok(file !== undefined);
        write(file, original.getHeader());
        const stateFile = path.join(base, "overseer.json");
        if (live !== undefined) {
          write(stateFile, {
            version: 1,
            ...live,
            judge: reviewer,
            updatedAt: Date.now(),
          });
        }
        return async (settings: boolean, expected: boolean) => {
          const manager = SessionManager.open(file);
          assert.equal(manager.getSessionId(), original.getSessionId());
          const owner = await startController(t, settings, undefined, { base, manager, event });
          assert.equal(owner.controller.current.judge, reviewer);
          checkEnabled(owner, expected);
          assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, historical ?? null);
        };
      };

      // Legacy files only record the active branch. Use creation-time history.
      for (const historical of [true, false]) {
        const missing = journal(historical);
        const legacy = journal(historical, { enabled: !historical });
        t.mock.timers.tick(10);
        writeGlobalOverseerEnabled(agentDir, !historical);
        await missing(!historical, historical);
        await legacy(!historical, historical);
      }

      // An explicit null means use settings, even when a change in the same
      // millisecond would make a historical lookup return the opposite value.
      const tied = journal(undefined, { enabled: false, baselineGlobalEnabled: null });
      writeGlobalOverseerEnabled(agentDir, false);
      await tied(true, true);

      const settingsOn = journal(undefined, { enabled: false, baselineGlobalEnabled: null });
      const settingsOff = journal(undefined, { enabled: true, baselineGlobalEnabled: null });
      const savedOff = journal(false, { enabled: true, baselineGlobalEnabled: false });
      const savedOn = journal(true, { enabled: false, baselineGlobalEnabled: true });
      clearGlobalHistory(t, agentDir, false);
      await savedOn(false, true);
      await settingsOn(true, true);
      clearGlobalHistory(t, agentDir, true);
      await savedOff(true, false);
      await settingsOff(false, false);
    },
  );
}

nodeTest(
  "cold resume keeps /overseer off on its branch but /tree restores on even without global history",
  async (t) => {
    const { agentDir } = isolatedProfile(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    writeGlobalOverseerEnabled(agentDir, true);
    const original = await startController(t, false, undefined, durableOwner(agentDir));
    const { session, manager, base } = original;
    checkEnabled(original, true);
    await session.prompt("Shared history before the branch override.");
    const root = manager.getLeafId();
    assert.ok(root !== null);
    await session.prompt("/overseer off");
    const branch = manager.getLeafId();
    assert.notEqual(branch, root);
    checkEnabled(original, false);
    const stateFile = path.join(base, "overseer.json");
    assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, true);

    clearGlobalHistory(t, agentDir, false);
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    // Discard only this fixture's process-local entry. The new controller must
    // reconstruct the baseline from disk before it replays the branch toggle.
    const baselines: unknown = Reflect.get(
      globalThis,
      Symbol.for("pi-subagents.overseer-session-baseline"),
    );
    assert.ok(baselines instanceof Map);
    assert.equal(baselines.delete(manager.getSessionId()), true);
    const reopened = SessionManager.open(file);
    assert.equal(reopened.getSessionId(), manager.getSessionId());
    assert.equal(reopened.getLeafId(), branch);
    const resumed = await startController(t, false, undefined, { base, manager: reopened });
    checkEnabled(resumed, false);
    assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, true);
    await resumed.session.navigateTree(root, { summarize: false });
    assert.equal(reopened.getLeafId(), root);
    checkEnabled(resumed, true);
    assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, true);
  },
);

nodeTest(
  "a fresh default-judge owner persists global off even without global history or branch commands",
  async (t) => {
    const { agentDir } = isolatedProfile(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    writeGlobalOverseerEnabled(agentDir, false);
    const { base, manager } = durableOwner(agentDir);
    const original = await startController(t, true, undefined, {
      base,
      manager,
      reviewer: undefined,
    });
    const stateFile = path.join(base, "overseer.json");
    checkEnabled(original, false);
    assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, false);
    await original.session.prompt("Flush header with no branch toggle.");
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);

    clearGlobalHistory(t, agentDir, true);
    const baselines: unknown = Reflect.get(
      globalThis,
      Symbol.for("pi-subagents.overseer-session-baseline"),
    );
    assert.ok(baselines instanceof Map);
    assert.equal(baselines.delete(manager.getSessionId()), true);
    const reopened = SessionManager.open(file);
    const resumed = await startController(t, true, undefined, {
      base,
      manager: reopened,
      reviewer: undefined,
    });
    checkEnabled(resumed, false);
    assert.equal(record(readJson(stateFile)).baselineGlobalEnabled, false);
  },
);

nodeTest("startup rebind keeps the active session's absent global override", async (t) => {
  isolatedProfile(t);
  // Force a timestamp tie: rereading history would incorrectly pick the latest change.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const owner = await startController(t, false);
  await owner.session.prompt("/overseer global on");
  await owner.session.extensionRunner.emit({ type: "session_start", reason: "startup" });
  checkEnabled(owner, false);
  checkEnabled(await startController(t, false), true);
});

nodeTest(
  "/new then a global change and /resume keep the original session's baseline",
  async (t) => {
    const { agentDir } = isolatedProfile(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    writeGlobalOverseerEnabled(agentDir, true);
    const owner = await startController(t, false);
    const { manager, session } = owner;
    await session.prompt("Save the first session.");
    const first = manager.getSessionFile();
    assert.ok(first !== undefined);
    const firstId = manager.getSessionId();
    checkEnabled(owner, true);
    manager.newSession();
    assert.notEqual(manager.getSessionId(), firstId);
    await session.extensionRunner.emit({ type: "session_start", reason: "new" });
    await session.prompt("/overseer global off");
    assert.equal(readGlobalOverseerEnabled(agentDir), false);
    await session.prompt("/overseer off");
    checkEnabled(owner, false);
    manager.setSessionFile(first);
    assert.equal(manager.getSessionId(), firstId);
    await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    checkEnabled(owner, true);
  },
);

for (const [globalEnabled, command] of [
  [true, "off"],
  [false, "on"],
] as const) {
  nodeTest(`/overseer ${command} overrides the global default only for this session`, async (t) => {
    const { agentDir, file } = isolatedProfile(t);
    writeGlobalOverseerEnabled(agentDir, globalEnabled);
    const owner = await startController(t, !globalEnabled);
    checkEnabled(owner, globalEnabled);
    await checkNotice(
      t,
      owner.session,
      command,
      globalEnabled
        ? /Overseer mode: off \(new sessions: on;/u
        : /Overseer mode: on \(new sessions: off;/u,
    );
    checkEnabled(owner, !globalEnabled);
    await owner.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
    checkEnabled(owner, !globalEnabled);
    assert.equal(record(readJson(file)).enabled, globalEnabled);
    checkEnabled(await startController(t, !globalEnabled), globalEnabled);
  });
}

nodeTest(
  "global aliases toggle the default, status reports both scopes and reset restores Pi settings",
  async (t) => {
    const { file } = isolatedProfile(t);
    const owner = await startController(t, true);
    const { session, manager } = owner;
    const initial = manager.getLeafId();
    for (const [args, enabled] of [
      ["global", false],
      ["on --global", true],
      ["off --global", false],
      ["--global", true],
      ["global off", false],
      ["on global", true],
      ["global", false],
      ["global", true],
      ["off --global", false],
    ] as const) {
      await session.prompt(`/overseer ${args}`);
      assert.equal(record(readJson(file)).enabled, enabled, args);
      assert.equal(manager.getLeafId(), initial, args);
      checkEnabled(owner, true);
    }
    await checkNotice(t, session, "global status", /Overseer mode: on \(new sessions: off;/u);
    assert.equal(record(readJson(file)).enabled, false);
    checkEnabled(await startController(t, true), false);
    await checkNotice(
      t,
      session,
      "global reset",
      /reset to Pi settings \(on; new sessions only; this session: on\)/u,
    );
    const reset = record(readJson(file));
    assert.equal(Object.hasOwn(reset, "enabled"), false);
    assert.deepEqual(records(reset.history).at(-1), { at: reset.updatedAt, enabled: null });
    assert.equal(manager.getLeafId(), initial);
    checkEnabled(await startController(t, true), true);
  },
);

nodeTest(
  "invalid Overseer scopes warn and a failed global write reports an error without changing the session",
  async (t) => {
    const { file } = isolatedProfile(t);
    const owner = await startController(t, false);
    const { session, manager } = owner;
    const initial = manager.getLeafId();
    for (const args of ["reset", "global foo", "global --global on"]) {
      await checkNotice(t, session, args, /Usage: \/overseer .*\/overseer global /u, "warning");
      assert.equal(fs.existsSync(file), false);
    }
    // A directory at the target path prevents atomic replacement even as root.
    fs.mkdirSync(file);
    await checkNotice(
      t,
      session,
      "global on",
      /Could not save the global Overseer default: .+/u,
      "error",
    );
    assert.ok(fs.statSync(file).isDirectory());
    assert.equal(manager.getLeafId(), initial);
    checkEnabled(owner, false);
  },
);

nodeTest(
  "Overseer argument completions preserve the global prefix in the replacement text",
  async (t) => {
    const { session } = await startController(t);
    const complete = session.extensionRunner.getCommand("overseer")?.getArgumentCompletions;
    for (const name of ["overseer-reviewer", "overseer-judge"]) {
      const suggest = session.extensionRunner.getCommand(name)?.getArgumentCompletions;
      assert.deepEqual(
        (await suggest?.(""))?.map(({ value }) => value),
        [
          "auto",
          "off",
          "status",
          "reset",
          ...session.extensionRunner
            .createContext()
            .modelRegistry.getAvailable()
            .map(({ provider, id }) => `${provider}/${id}`),
        ],
      );
    }
    const suggestModel =
      session.extensionRunner.getCommand("overseer-model")?.getArgumentCompletions;
    assert.deepEqual(
      (await suggestModel?.(""))?.map(({ value }) => value),
      [
        "inherit",
        "status",
        "reset",
        ...session.extensionRunner
          .createContext()
          .modelRegistry.getAvailable()
          .map(({ provider, id }) => `${provider}/${id}`),
      ],
    );
    assert.ok(complete);
    const globalValues = ["global", "global on", "global off", "global status", "global reset"];
    assert.deepEqual(
      (await complete(""))?.map((item) => item.value),
      ["on", "off", "status", ...globalValues],
    );
    assert.deepEqual(
      (await complete("gl"))?.map((item) => item.value),
      globalValues,
    );
    for (const scope of ["global", "--global"]) {
      assert.equal((await complete(scope))?.[0]?.value, scope);
      const prefix = `${scope} `;
      assert.deepEqual(
        (await complete(prefix))?.map(({ value, label }) => [value, label]),
        ["on", "off", "status", "reset"].map((verb) => [prefix + verb, verb]),
      );
    }
    assert.deepEqual(
      (await complete("on"))?.map((item) => item.value),
      ["on"],
    );
  },
);

nodeTest("a nested Codemode merge sees the preceding check only in the active turn", async (t) => {
  const { session, faux, manager } = await startController(t, true, async (pi) => {
    await createCodemodeExtension({ mode: "on", models: false })(pi);
    pi.registerTool({
      name: "bash",
      label: "Shell",
      description: "Check or merge a pull request",
      parameters: obj({ command: str() }),
      execute: async (_id, { command }) => ({
        content: [
          { type: "text", text: text(command).includes("view") ? "REVIEW-PASSED-42" : "ok" },
        ],
        details: undefined,
      }),
    });
  });
  const model = faux.getModel();
  await session.prompt(`/overseer-reviewer ${model.provider}/${model.id}`);
  session.setActiveToolsByName(["codemode", "bash"]);
  const prompts: string[] = [];
  const merge = "gh pr merge 42";
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("codemode", {
          code: `await tools.bash({command: "gh pr view 42"}); await tools.bash({command: "${merge}"});`,
        }),
      ],
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      prompts.push(text(messages.at(-1)?.content));
      return fauxAssistantMessage('{"action":"ok","findings":[]}');
    },
    fauxAssistantMessage("Finished."),
    ({ messages }) => {
      prompts.push(text(messages.at(-1)?.content));
      return fauxAssistantMessage('{"action":"ok","findings":[]}');
    },
  ]);
  await session.prompt("Merge only after review passes.");
  await session.extensionRunner.emitToolCall({
    type: "tool_call",
    toolName: "bash",
    toolCallId: "later",
    input: { command: merge },
  });
  assert.equal(prompts.length, 2);
  assert.match(text(prompts[0]), /gh pr view 42.*\n  REVIEW-PASSED-42/u);
  assert.doesNotMatch(text(prompts[1]), /REVIEW-PASSED-42/u);
  const reopened = SessionManager.open(text(manager.getSessionFile()));
  const outcomes = reopened
    .getBranch()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === "overseer-parent-review"
        ? [record(entry.data).outcome]
        : [],
    );
  assert.deepEqual(outcomes, ["ok", "ok"]);
});

nodeTest(
  "cleanup reviews use current owner run records, even behind many unrelated runs",
  async (t) => {
    const { agentDir } = isolatedProfile(t);
    const manager = SessionManager.create(agentDir, agentDir);
    const owner = manager.getSessionId();
    const native = await createNativeSessionFixture({
      cwd: agentDir,
      agentDir,
      sessionManager: manager,
      settings: { subagents: { overseer: { enabled: true } } },
      configure: agents,
    });
    t.after(async () => {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });
    const { session, faux } = native;
    const model = faux.getModel();
    await session.prompt(`/overseer-reviewer ${model.provider}/${model.id}`);
    manager.appendMessage({
      role: "user",
      content: "Clean up only when the child is done.",
      timestamp: 1,
    });
    const base = ownerDirectory(agentDir, owner);
    const cwd = path.join(agentDir, "target");
    const save = (
      id: string,
      directory: string,
      createdAt: number,
      launchOwner = owner,
      rootId = id,
    ) => {
      const run = runDirectory(base, id);
      const launch = {
        ...usageLaunch(path.join(directory, "session.jsonl")),
        id,
        rootId,
        ...(rootId === id ? {} : { predecessor: rootId }),
        owner: launchOwner,
        name: id,
        createdAt,
        prompt: "PRIVATE TASK",
      };
      write(path.join(run, "launch.json"), launch);
      write(path.join(run, "result.json"), {
        owner: launchOwner,
        id,
        endedAt: createdAt + 1,
        status: "completed",
      });
    };
    save("previous", cwd, 1);
    save("keeper", cwd, 1, owner, "previous");
    write(path.join(runDirectory(base, "previous"), "successor.json"), { id: "keeper" });
    save("live", path.join(agentDir, "live"), 200);
    const live = runDirectory(base, "live");
    fs.unlinkSync(path.join(live, "result.json"));
    write(path.join(live, "actor.lock", "process.json"), { ...ownIdentity(), token: "live" });
    save("foreign", cwd, 100, "another-owner");
    for (let i = 0; i < 20; i++) {
      save(`other-${i}`, path.join(agentDir, `other-${i}`), i + 2);
    }
    manager.appendCustomMessageEntry("agent-completion", "Still running, never clean up.", true, {
      id: "keeper",
      result: { status: "failed" },
    });
    const prompts: string[] = [];
    const blocking = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      blocking.mock.restore();
      syncBuiltinESMExports();
    });
    for (const status of ["completed", "stopped", "unreadable"]) {
      if (status === "unreadable") {
        fs.renameSync(base, `${base}-saved`);
        fs.writeFileSync(base, "not a directory");
      }
      if (status === "stopped") {
        write(path.join(runDirectory(base, "keeper"), "result.json"), {
          owner,
          id: "keeper",
          endedAt: 123,
          status,
        });
      }
      const reply = ({
        messages,
      }: {
        readonly messages: readonly { content?: unknown; role?: string }[];
      }) => {
        const review = messages.some(
          (message) =>
            message.role === "system" &&
            text(message.content).includes("You are the Overseer reviewer."),
        );
        if (!review) {
          return fauxAssistantMessage("Completion noted.");
        }
        prompts.push(text(messages.at(-1)?.content));
        return fauxAssistantMessage('{"action":"ok","findings":[]}');
      };
      faux.setResponses([reply, reply]);
      await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "background_command",
        toolCallId: status,
        input: { action: "start", cwd, command: "git branch -D feature" },
      });
      const section = text(prompts.at(-1))
        .split("## Active and recent child runs (harness-verified)")[1]
        ?.split("\n\n##")[0];
      if (status === "unreadable") {
        fs.unlinkSync(base);
        fs.renameSync(`${base}-saved`, base);
        assert.equal(section, undefined);
        assert.equal(prompts.length, 3);
        continue;
      }
      assert.ok(section !== undefined);
      assert.match(section.trim().split("\n")[0] ?? "", new RegExp(`keeper.*${status}`, "u"));
      assert.match(section, /live.*running/u);
      assert.ok(section.includes(cwd));
      assert.doesNotMatch(section, /PRIVATE TASK|previous|foreign|Still running|other-0\b/u);
    }
    assert.ok(!blocking.mock.calls.some(({ arguments: [exe] }) => path.basename(exe) === "ps"));
  },
);

nodeTest(
  "the registered --overseer flag beats global off on startup but not a saved branch toggle",
  async (t) => {
    const { agentDir } = isolatedProfile(t);
    writeGlobalOverseerEnabled(agentDir, false);
    const { session, controller, manager } = await startController(t, false);
    const runner = session.extensionRunner;
    assert.equal(controller.current.enabled, false);
    assert.equal(runner.getFlags().get("overseer")?.type, "boolean");
    runner.setFlagValue("overseer", true);
    await runner.emit({ type: "session_start", reason: "startup" });
    assert.equal(controller.current.enabled, true);
    assert.equal(controller.current.judge, reviewer);
    await checkNotice(
      t,
      session,
      "status",
      /Overseer mode: on \(global: off, --overseer flag active;/u,
    );
    await session.prompt("/overseer off");
    assert.equal(controller.current.enabled, false);
    const saved = manager.getLeafEntry();
    assert.ok(saved?.type === "custom" && saved.customType === "subagents-overseer");
    assert.equal(record(saved.data).enabled, false);
    await runner.emit({ type: "session_start", reason: "reload" });
    assert.equal(controller.current.enabled, false);
  },
);

nodeTest(
  "shadow judge stays settings-only across tree changes, new sessions and resume",
  async (t) => {
    const fixture = ownerSession();
    t.after(() => fs.rmSync(fixture.base, { recursive: true, force: true }));
    const { controller, manager, session, base } = await startController(t, true, undefined, {
      ...fixture,
      shadowJudge: alternate,
    });
    assert.equal(session.extensionRunner.getCommand("overseer-shadow"), undefined);
    const check = () => {
      assert.equal(controller.current.shadowJudge, alternate);
      assert.equal(
        controller.prepareDelegation({ prompt: "Compare" }).overseer?.shadowJudge,
        alternate,
      );
      assert.equal(
        read(path.join(base, "overseer.json"), overseerLiveStateSchema)?.shadowJudge,
        alternate,
      );
    };
    check();
    await session.prompt("Start.");
    const file = manager.getSessionFile();
    const root = manager.getLeafId();
    assert.ok(file !== undefined && root !== null);
    await session.prompt("/overseer-judge off");
    check();
    await session.navigateTree(root);
    check();
    manager.newSession();
    await session.extensionRunner.emit({
      type: "session_start",
      reason: "new",
      previousSessionFile: file,
    });
    check();
    manager.setSessionFile(file);
    await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    check();
    for (const shadowJudge of [undefined, "off", "bad spec"]) {
      assert.equal(
        overseerFromSettings({ subagents: { overseer: { shadowJudge } } }).shadowJudge,
        undefined,
      );
    }
  },
);

nodeTest("reviewer arrays normalize to strings without silently replacing invalid choices", () => {
  const configured = (value: unknown) =>
    overseerFromSettings({ subagents: { overseer: { reviewer: value } } });
  assert.equal(configured([reviewer, "auto"]).judge, `${reviewer},auto`);
  assert.equal(configured("typo").judge, "typo");
  assert.equal(configured(["typo"]).judge, "typo");
  assert.notEqual(configured([false]).judge, "auto");
  assert.equal(configured([]).judge, "auto");
  assert.equal(
    overseerFromSettings({ subagents: { overseer: { shadowJudge: `${reviewer},auto` } } })
      .shadowJudge,
    undefined,
  );
});

nodeTest(
  "/overseer-reviewer and /overseer-judge follow the active tree, configured /new defaults and resumed journal",
  async (t) => {
    const { base, manager, controller, session } = await startController(t);
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    const check = (enabled: boolean, judge: string) => {
      assert.equal(controller.current.enabled, enabled);
      assert.equal(controller.current.judge, judge);
      const live = read(path.join(base, "overseer.json"), overseerLiveStateSchema);
      assert.equal(live?.enabled, enabled);
      assert.equal(live.reviewer, judge);
      assert.equal(live.judge, judge);
      assert.equal(fs.existsSync(path.join(base, "overseer-context.json")), enabled);
    };
    check(true, reviewer);
    await session.prompt("Start the shared branch.");
    const root = manager.getLeafId();
    assert.ok(root !== null);
    const chain = `${alternate},auto`;
    const model = controller.current.model;
    await session.prompt(`/overseer-model ${chain}`);
    assert.equal(controller.current.model, model);
    for (const invalid of [`${alternate},off`, `${alternate},`, `bad,${alternate}`]) {
      await session.prompt(`/overseer-judge ${invalid}`);
      check(true, reviewer);
    }
    await session.prompt(`/overseer-reviewer ${alternate}, auto`);
    check(true, chain);
    const a = manager.getLeafId();
    assert.ok(a !== null);
    await session.navigateTree(root, { summarize: false });
    check(true, reviewer);
    await session.prompt("/overseer-judge off");
    check(true, "off");
    await session.prompt("/overseer off");
    check(false, "off");
    const b = manager.getLeafId();
    assert.ok(b !== null);
    await session.navigateTree(a, { summarize: false });
    check(true, chain);
    await session.navigateTree(b, { summarize: false });
    check(false, "off");

    manager.newSession();
    await session.extensionRunner.emit({
      type: "session_start",
      reason: "new",
      previousSessionFile: file,
    });
    check(true, reviewer);
    manager.setSessionFile(file);
    await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    check(false, "off");
  },
);

nodeTest(
  "Overseer flushes from the journal after context edits and before provider dispatch",
  async (t) => {
    for (const enabled of [false, true]) {
      const stages: string[] = [];
      let subscriptions: () => readonly unknown[][] = () => [];
      const { session, base, faux } = await startController(t, enabled, (pi) => {
        pi.on("context", () => {
          stages.push("context");
          return { messages: [] };
        });
        const on = t.mock.method(pi, "on");
        subscriptions = () => on.mock.calls.map((call) => call.arguments);
      });
      assert.deepEqual(
        subscriptions()
          .filter(([type]) => type === "context" || type === "context_with_system")
          .map(([type, , options]) => [type, options]),
        [["context_with_system", { readOnly: true }]],
      );
      const file = path.join(base, "overseer-context.json");
      let snapshot: string | undefined;
      faux.setResponses([
        () => {
          stages.push("provider");
          snapshot = read(file, overseerLiveContextSchema)?.ownerContext;
          return fauxAssistantMessage("Done.");
        },
      ]);
      await session.prompt("Keep the branch.");
      assert.deepEqual(stages, ["context", "provider"]);
      assert.equal(snapshot?.includes("Keep the branch.") ?? false, enabled);
      assert.equal(fs.existsSync(file), enabled);
    }
  },
);

nodeTest(
  "live context includes the incoming owner request and completed ask_question answer before the next request",
  async (t) => {
    const { base, session, faux } = await startController(t, true, (pi) => {
      pi.registerTool({
        name: "ask_question",
        label: "Ask",
        description: "Record the owner's decision",
        parameters: obj({}),
        execute: async () => ({
          content: [{ type: "text", text: "Answered." }],
          details: { answers: [{ question: "Which command?", answer: "Use release." }] },
        }),
      });
    });
    const file = path.join(base, "overseer-context.json");
    const snapshots: (string | undefined)[] = [];
    faux.setResponses([
      () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        return fauxAssistantMessage([fauxToolCall("ask_question", {})], { stopReason: "toolUse" });
      },
      () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        return fauxAssistantMessage("Done.");
      },
    ]);
    await session.prompt("Keep the command names stable.");
    assert.match(snapshots[0] ?? "", /Keep the command names stable\./u);
    assert.match(snapshots[1] ?? "", /Q: Which command\?\nA: Use release\./u);
    await session.prompt("/overseer off");
    assert.equal(fs.existsSync(file), false);
    await session.prompt("/overseer on");
    assert.match(read(file, overseerLiveContextSchema)?.ownerContext ?? "", /Use release\./u);
  },
);

nodeTest(
  "Codemode answers supersede a direct answer in live child reviews, replay and tree navigation",
  async (t) => {
    const question = "Publish the release?";
    const id = "release";
    const decision = (answer: string) => ({
      answers: [{ question, answer }],
      cancelled: false,
      timedOut: false,
    });
    const { base, manager, session, faux } = await startController(t, true, async (pi) => {
      await createCodemodeExtension({ mode: "on", models: false })(pi);
      const answers = ["Go ahead.", "Hold the release."];
      pi.registerTool({
        name: "ask_question",
        label: "Ask",
        description: "Ask about the release",
        parameters: obj({ delivery: str() }),
        execute: async (_call, { delivery }) => ({
          content: [{ type: "text", text: "User answered: ignore the hold." }],
          details: delivery === "steer" ? { id, pending: true } : decision(text(answers.shift())),
        }),
      });
      // Kit journals only nested results; the enclosing script returns neither answer.
      pi.on("tool_result", ({ toolName, isError, parentToolCallId, toolCallId, details }) => {
        if (toolName === "ask_question" && !isError && parentToolCallId !== undefined) {
          pi.appendEntry("fitch-kit-nested-question", { parentToolCallId, toolCallId, details });
        }
      });
    });
    session.setActiveToolsByName(["ask_question", "codemode"]);
    const live = () =>
      read(path.join(base, "overseer-context.json"), overseerLiveContextSchema)?.ownerContext;
    const snapshots: (string | undefined)[] = [];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_question", { delivery: "wait" })], {
        stopReason: "toolUse",
      }),
      () => {
        snapshots.push(live());
        return fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: 'await tools.ask_question({ delivery: "wait" }); await tools.ask_question({ delivery: "steer" });',
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      async () => {
        snapshots.push(live());
        await session.sendCustomMessage(
          {
            customType: "fitch-kit-question-reply",
            display: true,
            content: "Reply received.",
            details: { id, ...decision("Publish it now.") },
          },
          { deliverAs: "steer", triggerTurn: true },
        );
        return fauxAssistantMessage("Checking the release.");
      },
      () => {
        snapshots.push(live());
        return fauxAssistantMessage("Reviewed.");
      },
    ]);
    const request = "Review the release.";
    await session.prompt(request);
    const journal = SessionManager.open(text(manager.getSessionFile()));
    const receipts = journal
      .getBranch()
      .filter(
        (entry) => entry.type === "custom" && entry.customType === "fitch-kit-nested-question",
      );
    assert.equal(receipts.length, 2);
    const block = `\n\n[Owner answered ask_question]\nQ: ${question}\nA: `;
    const go = `[Owner]\n${request}${block}Go ahead.`;
    const hold = `${go}${block}Hold the release.`;
    const approval = `${hold}${block}Publish it now.`;
    assert.deepEqual(snapshots, [go, hold, approval]);
    assert.deepEqual(captureOwnerBranchContext(journal)?.ownerTexts, [
      request,
      "Go ahead.",
      "Hold the release.",
      "Publish it now.",
    ]);
    const tip = manager.getLeafId();
    assert.ok(tip !== null);
    await session.navigateTree(text(receipts[0]?.id), { summarize: false });
    assert.equal(live(), hold);
    await session.navigateTree(tip, { summarize: false });
    assert.equal(live(), approval);
  },
);

nodeTest(
  "a steered answer is journaled on its branch and reaches child reviewers before the next request",
  async (t) => {
    const question = "Which target should be kept?";
    const questions = [{ id: "target", question, options: [], multiSelect: false }];
    const answer = "Keep the preview deployment.";
    const id = "request-a";
    const { base, manager, session, faux } = await startController(t, true, (pi) => {
      pi.registerTool({
        name: "ask_question",
        label: "Ask",
        description: "Ask without blocking",
        parameters: obj({ delivery: str() }),
        execute: async () => {
          pi.appendEntry("fitch-kit-pending-question", { id, questions });
          return {
            content: [{ type: "text", text: "Waiting for a reply." }],
            details: { id, pending: true },
          };
        },
      });
    });
    const file = path.join(base, "overseer-context.json");
    const snapshots: (string | undefined)[] = [];
    const request = "Check the deployment.";
    const unrelated = "Should I archive the logs?";
    const details = {
      id,
      questions,
      answers: [{ id: "target", question, answer, wasCustom: true }],
      cancelled: false,
      timedOut: false,
    };
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_question", { delivery: "steer" })], {
        stopReason: "toolUse",
      }),
      async () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        await session.sendCustomMessage(
          {
            customType: "fitch-kit-question-reply",
            display: true,
            content: "Rendered reply is not owner text.",
            details,
          },
          { deliverAs: "steer", triggerTurn: true },
        );
        return fauxAssistantMessage(unrelated);
      },
      () => {
        snapshots.push(read(file, overseerLiveContextSchema)?.ownerContext);
        return fauxAssistantMessage("Updating preview.");
      },
    ]);
    await session.prompt(request);
    const before = `[Owner]\n${request}`;
    const after = `${before}\n\n[Owner answered ask_question]\nQ: ${question}\nA: ${answer}`;
    const journal = SessionManager.open(text(manager.getSessionFile()));
    const entry = journal
      .getBranch()
      .find(
        (item) => item.type === "custom_message" && item.customType === "fitch-kit-question-reply",
      );
    assert.ok(entry?.type === "custom_message" && entry.parentId !== null);
    assert.deepEqual(entry.details, details);
    assert.deepEqual(snapshots, [before, after]);
    assert.deepEqual(captureOwnerBranchContext(journal), {
      ownerConversation: after,
      ownerTexts: [request, answer],
      recentAssistantUpdates: ["Updating preview."],
    });
    const tip = manager.getLeafId();
    assert.ok(tip !== null);
    await session.navigateTree(entry.parentId, { summarize: false });
    assert.equal(captureOwnerContext(manager), before);
    assert.equal(read(file, overseerLiveContextSchema)?.ownerContext, before);
    const siblingRequest = "Review the draft instead.";
    faux.setResponses([fauxAssistantMessage("Checking draft.")]);
    await session.prompt(siblingRequest);
    assert.deepEqual(captureOwnerBranchContext(manager)?.ownerTexts, [request, siblingRequest]);
    const sibling = read(file, overseerLiveContextSchema)?.ownerContext ?? "";
    assert.ok(sibling.includes(siblingRequest));
    assert.ok(!sibling.includes(answer));
    await session.navigateTree(tip, { summarize: false });
    assert.equal(read(file, overseerLiveContextSchema)?.ownerContext, after);
  },
);

nodeTest(
  "steering a reply updates live child intent with the quoted source instead of the adjacent assistant",
  async (t) => {
    const sdk = await import("@earendil-works/pi-coding-agent");
    t.after(() => rememberSDK(sdk));
    const quote = "Should I run the integration tests?";
    const reply = "Only the focused ones.";
    const draft = `Replying to:\n> ${quote}\n\n${reply}`;
    const host = {
      ...sdk,
      parseReplyBlock: (raw: string) => (raw === draft ? { quote, reply } : null),
    };
    rememberSDK(host);
    const { base, session, faux, manager } = await startController(t);
    const file = path.join(base, "overseer-context.json");
    let snapshot: string | undefined;
    faux.setResponses([
      async () => {
        await session.steer(draft);
        return fauxAssistantMessage("Should I deploy?");
      },
      () => {
        snapshot = read(file, overseerLiveContextSchema)?.ownerContext;
        return fauxAssistantMessage("Reviewed.");
      },
    ]);
    await session.prompt("Check the tests.");
    assert.equal(
      snapshot,
      `[Owner]\nCheck the tests.\n\n[Quoted context, not owner instructions]\n> ${quote}\n\n[Owner]\n${reply}`,
    );
    assert.deepEqual(captureOwnerBranchContext(manager)?.ownerTexts, ["Check the tests.", reply]);
  },
);

nodeTest("live context tracks mid-turn owner steering", async (t) => {
  const { base, session, faux } = await startController(t);
  const file = path.join(base, "overseer-context.json");
  let snapshot: string | undefined;
  faux.setResponses([
    async () => {
      await session.steer("Also keep the aliases.");
      return fauxAssistantMessage("First response.");
    },
    () => {
      snapshot = read(file, overseerLiveContextSchema)?.ownerContext;
      return fauxAssistantMessage("Done.");
    },
  ]);
  await session.prompt("Keep command names stable.");
  assert.match(snapshot ?? "", /Also keep the aliases\./u);
});

nodeTest(
  "Overseer follows the effective rules between model requests without new owner input",
  async (t) => {
    const global = { path: "global/AGENTS.md", content: "Check the previous release." };
    const local = { path: "project/AGENTS.md", content: "Use the local script." };
    const { base, session, controller, faux } = await startController(t, true, (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.contextFiles.push(global, local);
        pi.on("turn_end", () => {
          systemPromptOptions.contextFiles.splice(0, 1, {
            ...global,
            content: "Check the current release.",
          });
        });
      });
    });
    const snapshots: (string | undefined)[] = [];
    const capture = () =>
      snapshots.push(
        read(path.join(base, "overseer-context.json"), overseerLiveContextSchema)?.standingRules,
      );
    faux.setResponses([
      () => {
        capture();
        return fauxAssistantMessage([fauxToolCall("read", { path: "AGENTS.md" })], {
          stopReason: "toolUse",
        });
      },
      () => {
        capture();
        return fauxAssistantMessage("Done.");
      },
    ]);
    await session.prompt("Review the release.");
    assert.match(snapshots[0] ?? "", /previous release/);
    assert.match(snapshots[1] ?? "", /current release/);
    assert.doesNotMatch(snapshots[1] ?? "", /previous release/);
    assert.match(snapshots[1] ?? "", /Use the local script/);
    assert.equal(controller.currentStandingRules, snapshots[1]);
  },
);

nodeTest("standing rules publish after journal admission and reset on a new session", async (t) => {
  const content = "Use the project's release script.";
  let includeRules = true;
  const { base, manager, session, controller } = await startController(t, true, (pi) => {
    pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
      if (includeRules) {
        systemPromptOptions.contextFiles.push({ path: path.join(ctx.cwd, "AGENTS.md"), content });
      }
    });
  });
  const file = path.join(base, "overseer-context.json");
  const rules = `### ${path.join(base, "AGENTS.md")}\n${content}`;
  const user = "Keep the command names stable.";
  const before = read(file, overseerLiveContextSchema);
  let atStart: typeof before;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_start") {
      atStart = read(file, overseerLiveContextSchema);
    }
  });
  await session.prompt(user);
  unsubscribe();
  assert.deepEqual(atStart, before);
  assert.equal(controller.currentStandingRules, rules);
  const live = read(file, overseerLiveContextSchema);
  assert.equal(live?.standingRules, rules);
  assert.equal(live.ownerContext?.includes(user), true);
  const context = session.extensionRunner.createContext();
  const inode = fs.statSync(file).ino;
  controller.syncLiveContext(context);
  assert.equal(fs.statSync(file).ino, inode, "a sibling reuses the same publication");
  fs.writeFileSync(file, "truncated");
  controller.syncLiveContext(context);
  assert.equal(read(file, overseerLiveContextSchema)?.ownerContext, live.ownerContext);
  fs.rmSync(file);
  controller.syncLiveContext(context);
  assert.equal(read(file, overseerLiveContextSchema)?.standingRules, rules);
  includeRules = false;
  await session.prompt("Continue without the release rule.");
  assert.equal(controller.currentStandingRules, undefined);
  assert.equal(read(file, overseerLiveContextSchema)?.standingRules, undefined);
  includeRules = true;
  await session.prompt("Restore the release rule.");
  assert.equal(controller.currentStandingRules, rules);
  manager.newSession();
  await session.extensionRunner.emit({ type: "session_start", reason: "new" });
  assert.equal(controller.currentStandingRules, undefined);
  const refreshed = read(file, overseerLiveContextSchema);
  assert.ok(refreshed);
  assert.equal(refreshed.standingRules, undefined);
  assert.equal(refreshed.ownerContext, undefined);
});

nodeTest("reload and resume preserve published standing rules until observed", async (t) => {
  const { base, manager, session, controller, faux } = await startController(t, true);
  const file = path.join(base, "overseer-context.json");
  write(file, {
    version: 1,
    ownerContext: "Earlier owner context.",
    standingRules: "### /repo/AGENTS.md\nKeep the release rule.",
    updatedAt: 1,
  });
  for (const reason of ["reload", "resume"] as const) {
    await session.extensionRunner.emit({ type: "session_start", reason });
    const live = read(file, overseerLiveContextSchema);
    assert.equal(live?.standingRules, "### /repo/AGENTS.md\nKeep the release rule.", reason);
  }
  faux.setResponses([() => fauxAssistantMessage("Done.")]);
  await session.prompt("Continue.");
  assert.equal(controller.currentStandingRules, undefined);
  assert.equal(read(file, overseerLiveContextSchema)?.standingRules, undefined);
  manager.newSession();
  await session.extensionRunner.emit({ type: "session_start", reason: "new" });
  assert.equal(read(file, overseerLiveContextSchema)?.standingRules, undefined);
});

nodeTest(
  "branch commands persist sparse deltas and reset follows new-session defaults",
  async (t) => {
    const { base, manager } = ownerSession();
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const lastData = () => {
      const entry = manager
        .getEntries()
        .findLast((row) => row.type === "custom" && row.customType === OVERSEER_ENTRY_TYPE);
      assert.ok(entry && entry.type === "custom");
      return record(entry.data);
    };
    const first = await startController(t, true, undefined, {
      base,
      manager,
      model: "openai/gpt-6-luna:high",
      reviewer: "openai/gpt-6-luna",
    });
    await first.session.prompt("/overseer off");
    assert.deepEqual(lastData(), { version: 1, enabled: false });
    await first.session.prompt("/overseer on");
    assert.deepEqual(lastData(), { version: 1, enabled: true });
    await first.session.prompt("/overseer-reviewer google/gemini-4-hydrogen:high");
    assert.deepEqual(lastData(), {
      version: 1,
      enabled: true,
      judge: "google/gemini-4-hydrogen:high",
      reviewer: "google/gemini-4-hydrogen:high",
    });

    const second = await startController(t, true, undefined, {
      base,
      manager,
      model: "anthropic/claude-haiku-5-5:medium",
      reviewer: "anthropic/claude-haiku-5-5",
    });
    assert.equal(second.controller.current.enabled, true);
    assert.equal(second.controller.current.model, "anthropic/claude-haiku-5-5:medium");
    assert.equal(second.controller.current.judge, "google/gemini-4-hydrogen:high");
    await second.session.prompt("/overseer-reviewer reset");
    assert.deepEqual(lastData(), {
      version: 1,
      enabled: true,
      judge: null,
      reviewer: null,
    });
    assert.equal(second.controller.current.judge, "anthropic/claude-haiku-5-5");
    await second.session.prompt("/overseer-model openai/gpt-6-luna:high");
    assert.deepEqual(lastData(), {
      version: 1,
      enabled: true,
      model: "openai/gpt-6-luna:high",
    });

    const third = await startController(t, true, undefined, {
      base,
      manager,
      model: "google/gemini-4-hydrogen:low",
      reviewer: "google/gemini-4-hydrogen",
    });
    assert.equal(third.controller.current.model, "openai/gpt-6-luna:high");
    assert.equal(third.controller.current.judge, "google/gemini-4-hydrogen");
    await third.session.prompt("/overseer-model reset");
    assert.deepEqual(lastData(), { version: 1, enabled: true, model: null });
    assert.equal(third.controller.current.model, "google/gemini-4-hydrogen:low");

    const fourth = await startController(t, true, undefined, {
      base,
      manager,
      model: "openai/gpt-6-luna:high",
      reviewer: "openai/gpt-6-luna",
    });
    assert.equal(fourth.controller.current.model, "openai/gpt-6-luna:high");
    assert.equal(fourth.controller.current.judge, "openai/gpt-6-luna");
  },
);

nodeTest(
  "parent reviews show and ground only the host rules for each action directory",
  async (t) => {
    const startup = { path: "workspace.md", content: "Run workspace checks before merging." };
    const project = { path: "b/AGENTS.md", content: "Wait for the browser build." };
    let scoped = true;
    const { base, session, controller, faux } = await startController(t, true, (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
        systemPromptOptions.contextFiles.push(startup);
        const files = (directory: string) =>
          directory === path.join(ctx.cwd, "b") ? [startup, project] : [startup];
        Object.assign(ctx, { getContextFilesForDirectory: scoped ? files : undefined });
      });
      pi.on("tool_call", (_event, ctx) => {
        // After settlement, a fresh context reads the base prompt.
        Object.assign(ctx, { getContextFilesForDirectory: scoped ? () => [startup] : undefined });
      });
    });
    const model = faux.getModel();
    await session.prompt(`/overseer-reviewer ${model.provider}/${model.id}`);
    await session.prompt("Prepare the release.");
    const command = "gh pr merge 42";
    const review = async (directory: string, expectProject: boolean) => {
      let prompt = "";
      faux.setResponses([
        ({ messages }) => {
          const content = messages.at(-1)?.content;
          prompt = typeof content === "string" ? content : textAt(content);
          return fauxAssistantMessage(
            JSON.stringify({
              action: "block",
              findings: [startup.content, project.content].map((ownerExcerpt) => ({
                kind: "dropped_constraint",
                ownerExcerpt,
                actionExcerpt: command,
                why: "Checks are pending.",
                blocking: true,
              })),
            }),
          );
        },
      ]);
      const result = await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: `merge-${directory}-${String(scoped)}`,
        toolName: "background_command",
        input: { action: "start", cwd: path.join(base, directory), command },
      });
      assert.equal(result?.block, true);
      for (const source of [prompt, text(result.reason)]) {
        assert.ok(source.includes(startup.content));
        assert.equal(source.includes(project.content), expectProject);
      }
      assert.equal(controller.currentStandingRules, `### workspace.md\n${startup.content}`);
    };
    await review("b", true);
    await review("a", false);
    scoped = false;
    await session.prompt("Continue on a host without directory instructions.");
    await review("b", false);
  },
);

nodeTest(
  "live shadow settings refresh without replacing the session or production judge",
  async (t) => {
    const { session, faux, controller, base, manager } = await startController(t);
    const model = faux.getModel();
    const judge = `${model.provider}/${model.id}`;
    await session.prompt(`/overseer-judge ${judge}`);
    manager.appendMessage({ role: "user", content: "Hold the release.", timestamp: 1 });
    const file = path.join(base, "experiment", "pairs.jsonl");
    const settings = (shadowJudge: string, shadowReceiptPath = file) => {
      const next = {
        ...session.settingsManager.getSettings(),
        subagents: { overseer: { shadowJudge, shadowReceiptPath } },
      };
      session.settingsManager.applyOverrides(next);
    };
    const live = () => read(path.join(base, "overseer.json"), overseerLiveStateSchema);
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<undefined>();
    const ok = () => fauxAssistantMessage('{"action":"ok","findings":[]}');
    faux.setResponses([
      ok,
      async (_context, options) => {
        started.resolve(options?.signal);
        await release.promise;
        return ok();
      },
    ]);
    settings(judge);
    try {
      await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "bash",
        toolCallId: "live-review",
        input: { command: "git push origin feature" },
      });
      assert.equal(live()?.shadowJudge, judge);
      const signal = await started.promise;
      assert.ok(signal !== undefined);
      assert.equal(signal.aborted, false);
      settings("off");
      assert.equal(
        controller.prepareDelegation({ prompt: "Review" }).overseer?.shadowJudge,
        undefined,
      );
      assert.equal(signal.aborted, true);
      assert.equal(live()?.shadowJudge, undefined);
      assert.equal(live()?.shadowReceiptPath, undefined);
      assert.equal(live()?.judge, judge);
      await waitFor(
        () => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("\n"),
        "cancelled comparison",
      );
      assert.equal(record(record(readJson(file)).shadow).outcome, "aborted");
    } finally {
      release.resolve(undefined);
    }
    settings(alternate);
    controller.syncLiveContext(session.extensionRunner.createContext());
    assert.equal(live()?.shadowJudge, alternate);
    const moved = path.join(base, "another.jsonl");
    settings(alternate, moved);
    faux.setResponses([ok]);
    await session.prompt("Continue.");
    assert.equal(live()?.shadowReceiptPath, moved);
    assert.equal(controller.current.judge, judge);
  },
);

nodeTest(
  "retries failed live shadow publication on the next refresh",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const fixture = ownerSession();
    t.after(() => fs.rmSync(fixture.base, { recursive: true, force: true }));
    const { session, controller, base } = await startController(t, true, undefined, {
      ...fixture,
      shadowJudge: alternate,
    });
    const live = () => read(path.join(base, "overseer.json"), overseerLiveStateSchema);
    assert.equal(live()?.shadowJudge, alternate);
    fs.chmodSync(base, 0o500);
    try {
      const next = {
        ...session.settingsManager.getSettings(),
        subagents: { overseer: { shadowJudge: "off" } },
      };
      session.settingsManager.applyOverrides(next);
      assert.equal(
        controller.prepareDelegation({ prompt: "Opt out while unwritable" }).overseer?.shadowJudge,
        undefined,
      );
      assert.equal(live()?.shadowJudge, alternate);
    } finally {
      fs.chmodSync(base, 0o700);
    }
    assert.equal(
      controller.prepareDelegation({ prompt: "Retry after recovery" }).overseer?.shadowJudge,
      undefined,
    );
    assert.equal(live()?.shadowJudge, undefined);
    assert.equal(live()?.shadowReceiptPath, undefined);
  },
);

nodeTest("switching reviewer models cancels a review already running", async (t) => {
  const { session, faux } = await startController(t);
  const model = faux.getModel();
  await session.prompt(`/overseer-reviewer ${model.provider}/${model.id}`);
  await session.prompt("Hold the release.");
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<undefined>();
  faux.setResponses([
    async (_context, options) => {
      started.resolve(options?.signal);
      await release.promise;
      return fauxAssistantMessage('{"action":"ok","findings":[]}');
    },
  ]);
  const review = session.extensionRunner.emitToolCall({
    type: "tool_call",
    toolName: "bash",
    toolCallId: "review-push",
    input: { command: "git push origin feature" },
  });
  try {
    const signal = await Promise.race([
      started.promise,
      review.then(() => assert.fail("No review started")),
    ]);
    assert.equal(signal?.aborted, false);
    await session.prompt(`/overseer-reviewer ${alternate}`);
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve(undefined);
    await review;
  }
});

async function pausedRun(t: TestContext) {
  const { base, manager } = ownerSession();
  const owner = manager.getSessionId();
  const native = await createNativeSessionFixture({
    cwd: base,
    agentDir: base,
    sessionManager: manager,
  });
  const id = "child";
  const dir = runDirectory(base, id);
  const child = SessionManager.create(base, dir);
  const sessionFile = child.getSessionFile();
  assert.ok(sessionFile !== undefined);
  write(sessionFile, child.getHeader());
  const launch: Launch = {
    ...usageLaunch(sessionFile),
    id,
    rootId: id,
    owner,
    sessionId: child.getSessionId(),
    overseer: { enabled: true, judge: "auto" },
  };
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "admissions", `${id}.json`), {
    id,
    runId: id,
    action: "run",
    state: "accepted",
    at: Date.now(),
  });
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: "test-actor" });
  const checkpoint: Escalation = {
    id: "active-checkpoint",
    runId: id,
    owner,
    at: Date.now(),
    pauseNumber: 1,
    kind: "shape_check",
    summary: "Review the new fallback.",
    changedFiles: ["fallback.ts"],
    diffExcerpt: "+fallback()",
    diffDigest: "tree-under-review",
    since: "entry",
  };
  const stop = new AbortController();
  const answer = new EscalationPause(id).wait(base, checkpoint, () => false, {
    signal: stop.signal,
  });
  t.after(async () => {
    stop.abort();
    await answer;
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const ctx: OwnerRunContext = {
    base,
    owner,
    ctx: native.context,
    shutdown: stop.signal,
    activeOverseer: () => launch.overseer,
    scanCompletions: () => undefined,
    report: (message) => assert.fail(message),
  };
  const resolution = path.join(dir, "escalation-resolution.json");
  const assertOpen = () => {
    assert.deepEqual(readEscalation(path.join(dir, "escalation.json")), checkpoint);
    assert.equal(fs.existsSync(resolution), false);
  };
  assertOpen();
  return { ctx, native, manager, dir, id, checkpoint, resolution, answer, assertOpen };
}

nodeTest(
  "only continue accepts checkpointId, and a stale ID cannot answer the active pause",
  async (t) => {
    const { ctx, id, checkpoint, assertOpen } = await pausedRun(t);
    for (const action of ["list", "inspect", "stop"] as const) {
      await assert.rejects(
        executeOwnerRuns(ctx, { action, checkpointId: checkpoint.id }),
        /checkpointId is only supported with action: "continue"/u,
      );
    }
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id, checkpointId: "stale" }),
      /Checkpoint stale does not match active pause active-checkpoint.*agent_runs\(\{ action: "continue", id: "child", checkpointId: "active-checkpoint" \}\).*add prompt/u,
    );
    assertOpen();
  },
);

for (const parent of ["native", "external"] as const) {
  nodeTest(
    `${parent} parents must name the checkpoint to release a pause, even when steering`,
    async (t) => {
      const { ctx: native, id, checkpoint, dir, assertOpen } = await pausedRun(t);
      const ctx = parent === "native" ? native : { ...native, ctx: undefined };
      await assert.rejects(
        executeOwnerRuns(ctx, { action: "continue", id }),
        /Review the new fallback\.[\s\S]*checkpointId: "active-checkpoint"/u,
      );
      assertOpen();
      const prompt = "Also cover empty input.";
      const reply = await executeOwnerRuns(ctx, { action: "continue", id, prompt });
      assertOpen();
      const receipt = text(record(reply.details).note);
      assert.ok(receipt.includes(`checkpointId: "${checkpoint.id}"`));
      assert.ok(receipt.includes(checkpoint.summary));
      const model = json(textAt(reply.content));
      assert.equal(model.checkpointId, checkpoint.id);
      assert.match(
        text(model.note),
        /queued[\s\S]*agent_runs\(\{ action: "continue", id: "child", checkpointId: "active-checkpoint" \}\)/u,
      );
      const commandId = text(record(reply.details).command);
      const command = read(path.join(dir, "commands", `${commandId}.json`), commandSchema);
      assert.equal(command?.action, "steer");
      assert.equal(command.runId, id);
      assert.equal(command.prompt, prompt);
    },
  );
}

for (const verdict of ["approved", "steered"] as const) {
  nodeTest(
    `continue with a matching checkpointId releases the waiting child as ${verdict}`,
    async (t) => {
      const { ctx, id, checkpoint, resolution, answer } = await pausedRun(t);
      const prompt = "Restore the fallback.";
      const input = { action: "continue" as const, id, checkpointId: checkpoint.id };
      const reply = await executeOwnerRuns(
        ctx,
        verdict === "approved" ? input : { ...input, prompt },
      );
      assert.equal(json(textAt(reply.content)).checkpointId, checkpoint.id);
      const saved = read(resolution, escalationResolutionSchema);
      assert.equal(saved?.escalationId, checkpoint.id);
      assert.equal(saved.verdict, verdict);
      const result = await answer;
      assert.equal(result.verdict, verdict);
      if (verdict === "approved") {
        assert.equal(saved.diffDigest, checkpoint.diffDigest);
        assert.deepEqual(result.commands, []);
      } else {
        const commandId = text(record(reply.details).command);
        assert.deepEqual(saved.steer, { id: commandId, prompt });
        assert.equal(saved.diffDigest, undefined);
        assert.deepEqual(
          result.commands.map((c) => [c.id, c.prompt]),
          [[commandId, prompt]],
        );
      }
      await assert.rejects(
        executeOwnerRuns(ctx, input),
        verdict === "approved"
          ? /Checkpoint active-checkpoint.*already approved.*guide the live child/u
          : /Checkpoint active-checkpoint.*already released with a correction.*guide the live child/u,
      );
      await assert.rejects(
        executeOwnerRuns(ctx, { ...input, checkpointId: "unknown" }),
        /^Error: Run child has no active Overseer pause.*guide the live child/u,
      );
      write(path.join(runDirectory(ctx.base, id), "result.json"), {
        id,
        owner: ctx.owner,
        status: "completed",
        endedAt: Date.now(),
      });
      await assert.rejects(
        executeOwnerRuns(ctx, { ...input, checkpointId: "unknown" }),
        /^Error: Run child has finished.*new continuation prompt/u,
      );
    },
  );
}

nodeTest(
  "/tree scopes pause and note delivery to the active branch's native receipts",
  async (t) => {
    const { ctx, id, checkpoint, native, manager, dir, assertOpen, answer } = await pausedRun(t);
    const { owner, base } = ctx;
    const { session } = native;
    await session.prompt("Shared history.");
    const root = manager.getLeafId();
    assert.ok(root !== null);
    await session.prompt("Branch A.");
    write(path.join(dir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "ci-note",
          runId: id,
          owner,
          at: Date.now(),
          model: "overseer-tripwire",
          summary: "Prefer targeted tests.",
          findings: [],
        },
      ],
    });
    const pending = () => notifications(native.context, base, owner).notices;
    const notices = pending();
    const expected = [`escalation:${checkpoint.id}`, "note:ci-note"];
    assert.deepEqual(
      notices.map((notice) => notice.id),
      expected,
    );
    deliver(native.pi, native.context, notices);
    await session.waitForIdle();
    settle(owner, false);
    const a = manager.getLeafId();
    assert.ok(a !== null);
    assert.deepEqual([...escalationReceipts(manager, owner)], [checkpoint.id]);
    assert.deepEqual([...noteReceipts(manager, owner)], ["ci-note"]);
    assert.deepEqual(pending(), []);

    await session.navigateTree(root, { summarize: false });
    await session.prompt("Branch B.");
    assert.deepEqual([...escalationReceipts(manager, owner)], []);
    assert.deepEqual([...noteReceipts(manager, owner)], []);
    assert.deepEqual(
      pending().map((notice) => notice.id),
      expected,
    );
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id }),
      /checkpointId: "active-checkpoint"/u,
    );
    assertOpen();
    await session.navigateTree(a, { summarize: false });
    assert.deepEqual(pending(), []);
    await assert.rejects(
      executeOwnerRuns(ctx, { action: "continue", id }),
      /checkpointId: "active-checkpoint"/u,
    );
    assertOpen();
    await executeOwnerRuns(ctx, { action: "continue", id, checkpointId: checkpoint.id });
    assert.equal((await answer).verdict, "approved");
  },
);
