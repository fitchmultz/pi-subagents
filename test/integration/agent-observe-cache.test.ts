import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { spy } from "sinon";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import subagents from "../../src/index.ts";
import { trackDirectoryArms } from "../support/agent-directory-watches.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { until, waitForCompletionTurn } from "../support/agent-observe-integration.ts";
import { createObserveTuiSession, type ObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined, record } from "../support/assertions.ts";

function writeFixture(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
}

function publishCacheRun(options: {
  readonly root: string;
  readonly base: string;
  readonly owner: string;
  readonly identity: ReturnType<typeof ownIdentity> & { readonly token: string };
  readonly id: string;
  readonly complete: boolean;
}) {
  const { root, base, owner, identity, id, complete } = options;
  const dir = path.join(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const native = sdk.SessionManager.create(root, dir);
  const file = native.getSessionFile();
  assertDefined(file);
  fs.writeFileSync(file, `${JSON.stringify(native.getHeader())}\n`);
  const launch = {
    ...usageLaunch(file),
    id,
    rootId: id,
    owner,
    sessionId: native.getSessionId(),
  };
  writeFixture(path.join(dir, "launch.json"), launch);
  writeFixture(path.join(dir, "actor.lock/process.json"), identity);
  writeFixture(path.join(dir, "commands/guidance.json"), {
    id: "guidance",
    runId: id,
    action: "steer",
    prompt: "private guidance",
    createdAt: 1,
  });
  fs.writeFileSync(path.join(dir, "output.txt"), "PRIVATE_OUTPUT");
  if (complete) {
    writeFixture(path.join(dir, "result.json"), { id, owner, status: "completed", endedAt: 1 });
  }
  return launch;
}

for (const mode of [
  "default",
  "id",
  "name after inventory recovery",
  "explicit history",
] as const) {
  nodeTest(
    `cold native observer resolves selection beyond the first batch (${mode})`,
    async (t) => {
      const liveId = "zz-cold-actor";
      const liveName = "cold-live-child";
      const identity = { ...ownIdentity(), token: liveId };
      const {
        base: inventoryBase,
        terminal,
        shown,
        reconcile,
        sendCommand,
      } = await createObserveTuiSession(t, {
        prefix: "observer-cold-",
        providerName: "observe-cold",
        observerMode: "manual",
        initialScan: false,
        prepare: ({ root, base, owner }) => {
          for (let index = 0; index < 100; index++) {
            const archive = publishCacheRun({
              root,
              base,
              owner,
              identity,
              id: `archive-${index}`,
              complete: true,
            });
            if (index < 2) {
              sdk.SessionManager.open(archive.sessionFile).appendMessage({
                role: "user",
                content: `COLD_ARCHIVE_JOURNAL_${index}`,
                timestamp: 1,
              });
            }
          }
          const live = publishCacheRun({
            root,
            base,
            owner,
            identity,
            id: liveId,
            complete: false,
          });
          write(path.join(base, liveId, "launch.json"), { ...live, name: liveName });
          sdk.SessionManager.open(live.sessionFile).appendMessage({
            role: "user",
            content: "COLD_LIVE_JOURNAL",
            timestamp: 1,
          });
        },
      });
      // Hold only the queued batches. The real TUI, saved journals, and liveness checks still run.
      t.mock.timers.enable({ apis: ["setImmediate"] });
      let opened: Promise<void>;
      if (mode === "name after inventory recovery") {
        const movedBase = `${inventoryBase}-cold`;
        fs.renameSync(inventoryBase, movedBase);
        try {
          fs.writeFileSync(inventoryBase, "not a directory");
          opened = sendCommand(`/agents ${liveName}`);
          await until(
            () => shown().includes("ENOTDIR"),
            "cold inventory reports its real error",
            shown,
          );
          assert.doesNotMatch(shown(), /Completed · end of transcript/u);
        } finally {
          fs.rmSync(inventoryBase, { force: true });
          fs.renameSync(movedBase, inventoryBase);
        }
        reconcile();
      } else {
        opened = sendCommand(mode === "id" ? `/agents ${liveId}` : "/agents");
      }
      await until(() => shown().includes("All 101"), "cold workbench mounts", shown);
      if (mode === "explicit history") {
        terminal.send("3");
        await until(
          () => shown().includes("COLD_ARCHIVE_JOURNAL_0"),
          "explicit All opens archive",
          shown,
        );
        terminal.send("\x1b[B");
        await until(
          () => shown().includes("COLD_ARCHIVE_JOURNAL_1"),
          "keyboard selects another archived run",
          shown,
        );
      } else {
        assert.doesNotMatch(shown(), /COLD_ARCHIVE_JOURNAL/u);
      }
      if (mode === "id" || mode === "name after inventory recovery") {
        await until(
          () => shown().includes("COLD_LIVE_JOURNAL") && shown().includes("Following live"),
          "requested journal opens without running the queued history batches",
          shown,
        );
      }
      assert.match(shown(), /checking…/u, "the archive is still incomplete");
      await until(
        () => {
          t.mock.timers.tick(0);
          return shown().includes("Active 1") && !shown().includes("checking…");
        },
        "remaining history batches and live child finish publishing",
        shown,
        4_000,
      );
      if (mode === "explicit history") {
        assert.match(shown(), /◉ All 101/u);
        assert.match(
          shown(),
          /COLD_ARCHIVE_JOURNAL_1/u,
          "hydration preserves the selected reading",
        );
      } else {
        assert.match(shown(), /◉ Active 1/u, "a cold live child is selected on Active");
        await until(
          () => shown().includes("COLD_LIVE_JOURNAL") && shown().includes("Following live"),
          "live journal is open",
          shown,
        );
      }
      terminal.send("\x1b");
      await opened;
    },
  );
}

nodeTest(
  "native observer caches completed metadata, probes each active root once per tick, strips only active work and resolves ambiguity beyond its row cache",
  { timeout: 30000 },
  async (t) => {
    const identity = { ...ownIdentity(), token: "native-observer-fixture" };
    let firstId = "";
    let secondId = "";
    let completedIds = new Set<string>();
    let activeLaunch: ReturnType<typeof publishCacheRun> | undefined;

    const createOpenSpy = () => spy(fs, "openSync");
    const createKillSpy = () => spy(process, "kill");
    const createReaddirSpy = () => spy(fs, "readdirSync");
    let opens: ReturnType<typeof createOpenSpy> | undefined;
    let probes: ReturnType<typeof createKillSpy> | undefined;
    let scans: ReturnType<typeof createReaddirSpy> | undefined;
    let sessionBase = "";

    const opened = () =>
      (opens?.getCalls() ?? []).flatMap((call) => {
        const args: readonly unknown[] = call.args;
        return typeof args[0] === "string" ? [args[0]] : [];
      });
    const identityProbes = () =>
      (probes?.getCalls() ?? []).filter((call) => {
        const args: readonly unknown[] = call.args;
        return args[0] === process.pid && args[1] === 0;
      }).length;
    const scanned = () =>
      (scans?.getCalls() ?? []).some((call) => {
        const args: readonly unknown[] = call.args;
        return args[0] === sessionBase;
      });
    const resetSpies = () => {
      opens?.resetHistory();
      probes?.resetHistory();
      scans?.resetHistory();
    };

    const state: { session?: ObserveTuiSession } = {};
    const session = await createObserveTuiSession(t, {
      prefix: "observer-cache-",
      providerName: "observe-fixture",
      observerMode: "manual",
      prepare: ({ root, base, owner }) => {
        sessionBase = base;
        for (let i = 0; i < 122; i++) {
          publishCacheRun({ root, base, owner, identity, id: `completed-${i}`, complete: true });
        }
        const ids = fs.readdirSync(base).sort();
        const first = ids.at(-2);
        const second = ids.at(-1);
        const stopped = ids.at(-3);
        assert.ok(first !== undefined && second !== undefined && stopped !== undefined);
        firstId = first;
        secondId = second;
        completedIds = new Set(ids.slice(0, -2));

        const stoppedLaunch = record(
          JSON.parse(fs.readFileSync(path.join(base, stopped, "launch.json"), "utf8")),
        );
        write(path.join(base, stopped, "launch.json"), {
          ...stoppedLaunch,
          name: "stopped-history",
          persistent: true,
          createdAt: 1000,
        });
        write(path.join(base, stopped, "result.json"), {
          id: stopped,
          owner,
          status: "stopped",
          endedAt: 1000 + 75 * 60_000,
        });

        activeLaunch = {
          ...publishCacheRun({ root, base, owner, identity, id: firstId, complete: false }),
          name: "active-first",
        };
        fs.rmSync(path.join(base, firstId, "result.json"));
        fs.rmSync(path.join(base, secondId, "result.json"));
        write(path.join(base, firstId, "launch.json"), activeLaunch);
        write(path.join(base, secondId, "launch.json"), {
          ...activeLaunch,
          id: secondId,
          name: "active-second",
          persistent: true,
          createdAt: Date.now() - (2 * 60 + 5) * 60_000,
          rootId: firstId,
          predecessor: firstId,
        });
      },
      beforeInit: () => {
        t.mock.timers.enable({ apis: ["setImmediate"] });
        opens = createOpenSpy();
        probes = createKillSpy();
        scans = createReaddirSpy();
        syncBuiltinESMExports();
      },
      onBeforeDispose: () => {
        if (t.signal.aborted && state.session !== undefined) {
          const view = state.session.view();
          t.diagnostic(
            `Cancelled observer-cache state: ${JSON.stringify({
              screen: view instanceof TuiAltScreen ? view.getScreenLines() : [],
              terminalTail: state.session.terminal.output.slice(-8192),
              opens: opened().slice(-20),
              scans: scans?.callCount ?? 0,
              probes: identityProbes(),
            })}`,
          );
        }
      },
      onAfterRestore: (root) => {
        opens?.restore();
        probes?.restore();
        scans?.restore();
        syncBuiltinESMExports();
        fs.rmSync(root, { recursive: true, force: true });
      },
    });
    state.session = session;
    assertDefined(activeLaunch);

    const { root, base, owner, terminal, shown, reconcile, sendCommand } = session;
    const screen = session.screen();
    const ui = session.ui();
    assertDefined(ui);

    await until(
      () => terminal.text().includes("Agents: checking live runs… · /agents"),
      "incomplete native inventory qualifies the active count naturally",
    );
    terminal.clear();
    const loading = sendCommand("/agents");
    await until(
      () =>
        shown().includes("Agents · read-only") &&
        shown().includes("checking…") &&
        shown().includes("All 122"),
      "workbench is rendered before the final metadata batch",
      shown,
    );
    terminal.send("1");
    await until(
      () => shown().includes("Checking saved child runs…"),
      "Active tab reports checking while metadata scan is incomplete",
      shown,
    );
    assert.doesNotMatch(shown(), /No active child runs|No saved child runs/);
    terminal.send("3");
    await until(
      () => {
        t.mock.timers.tick(0);
        return (
          shown().includes("Active 2") &&
          shown().includes("All 122") &&
          !shown().includes("checking…")
        );
      },
      "initial owner metadata scan has completed",
      shown,
    );
    t.mock.timers.reset();
    await until(
      () =>
        shown().includes("stopped-history") &&
        shown().includes("cancelled") &&
        shown().includes("1h15m"),
      "All tab keeps stopped persistent history with frozen duration",
      shown,
    );
    terminal.send("1");
    await until(
      () =>
        shown().includes("◉ Active 2") &&
        shown().includes("active-first") &&
        shown().includes("active-second"),
      "Active tab shows active runs only",
      shown,
    );
    const activeRoster = shown().split("── Inspector ──")[0] ?? shown();
    assert.doesNotMatch(activeRoster, /completed-\d/, "completed rows stay out of the Active tab");
    terminal.send("\x1b");
    await loading;
    await until(
      () =>
        !shown().includes("Agents · read-only") &&
        shown().includes("● active-first · running") &&
        shown().includes("● active-second · persistent · 2h 5m elapsed · running"),
      "strip renders the completed inventory scan after the workbench closes",
      shown,
    );
    assert.doesNotMatch(shown(), /stopped-history/, "stopped history stays out of the strip");
    assert.doesNotMatch(shown(), /completed-\d/, "completed rows stay out of the widget");

    const status = "Agents: 2 active · /agents";
    for (const name of ["light", "dark"]) {
      assert.equal(ui.setTheme(name).success, true);
      const accent = ui.getTheme(name)?.fg("muted", status);
      assertDefined(accent);
      await until(
        () => screen.getScreenLines().some((line) => line.includes(accent)),
        `native ${name} theme change restyles the visible strip`,
        shown,
      );
    }

    assert.equal(opened().filter((file) => file.endsWith("/launch.json")).length, 122);
    assert.ok(
      identityProbes() >= 1,
      "cold inventory proves liveness before presenting active runs",
    );

    resetSpies();
    reconcile();
    await until(scanned, "next actual metadata scan processed the owner inventory");
    const reads = opened();
    assert.ok(
      reads.includes(path.join(base, secondId, "result.json")),
      "completed history never consumes the warm active refresh budget",
    );
    assert.equal(
      reads.filter((file) => file.endsWith("/launch.json")).length,
      0,
      "immutable launch prompts are not re-read",
    );
    assert.equal(
      reads.filter((file) => completedIds.has(path.relative(base, file).split(path.sep)[0] ?? ""))
        .length,
      0,
      "completed metadata and idle actors are cached",
    );
    assert.equal(
      reads.filter((file) => file.includes("/commands/") || file.endsWith("/output.txt")).length,
      0,
      "inventory never reads guidance prompts or output",
    );
    assert.equal(identityProbes(), 1, "one actual PID liveness probe per active root per tick");

    write(path.join(base, firstId, "successor.json"), { id: secondId });
    terminal.setSize(67, 29);
    resetSpies();
    reconcile();
    await until(scanned, "owner processes the published A-to-B successor on the next scan");
    assert.ok(opened().includes(path.join(base, firstId, "successor.json")));
    assert.equal(
      identityProbes(),
      1,
      "only successor B probes its shared live actor; superseded A does not",
    );
    await until(
      () =>
        shown().includes("Agents: 1 active · /agents") &&
        shown().includes("● active-second · persistent · 2h 5m elapsed · running"),
      "the native strip shows live work without carrying historical failures or totals",
      shown,
    );
    assert.doesNotMatch(shown(), /Attention|Issues|122 runs|active-first|stopped-history/u);
    terminal.setSize(100, 32);

    terminal.click(screen, "● active-second");
    await until(
      () =>
        shown().includes("Agents · read-only") &&
        shown().includes("◉ [1/1] … active-second · running") &&
        shown().includes("selected · persistent · 2h 5m elapsed"),
      "clicking the strip opens the live successor",
      shown,
    );
    terminal.send("2");
    await until(
      () =>
        shown().includes("◉ Issues 1") &&
        shown().includes("active-first") &&
        shown().includes("interrupted"),
      "Issues surfaces the interrupted predecessor while its successor runs",
      shown,
    );
    terminal.send("3");
    await until(
      () => shown().includes("◉ All 122") && shown().includes("active-second"),
      "All surfaces live and historical runs",
      shown,
    );
    terminal.send("\x1b");
    await until(() => !shown().includes("Agents · read-only"), "workbench closes", shown);

    const movedBase = `${base}-moved`;
    fs.renameSync(base, movedBase);
    try {
      fs.writeFileSync(base, "not a directory");
      reconcile();
      await until(
        () => shown().includes("Agents: live status unavailable · /agents"),
        "a failed inventory scan does not advertise previously live names",
        shown,
      );
      assert.doesNotMatch(shown(), /active-second/);
      const unreadableInventory = sendCommand("/agents");
      await until(() => shown().includes("ENOTDIR"), "the workbench retains the scan error", shown);
      terminal.send("\x1b");
      await unreadableInventory;
    } finally {
      fs.rmSync(base, { force: true });
      fs.renameSync(movedBase, base);
    }
    reconcile();
    await until(
      () => shown().includes("Agents: 1 active · /agents"),
      "the live strip recovers after inventory becomes readable",
      shown,
    );

    write(path.join(base, secondId, "result.json"), {
      id: secondId,
      owner,
      status: "completed",
      endedAt: 1,
    });
    resetSpies();
    reconcile();
    await until(scanned, "owner processes B's canonical completion on the next scan");
    assert.ok(
      opened().includes(path.join(base, secondId, "result.json")),
      "warm B refresh is not delayed behind 120 completed histories",
    );
    assert.equal(
      opened().filter((file) => file.startsWith(path.join(base, firstId) + path.sep)).length,
      0,
      "immutable superseded A remains cached even without a result",
    );
    assert.equal(
      identityProbes(),
      0,
      "B's live idle actor is not probed after canonical completion",
    );
    await until(
      () => !shown().includes("Agents:"),
      "fully scanned zero-active work removes the strip despite interrupted and stopped history",
      shown,
    );

    terminal.clear();
    const predecessor = sendCommand(`/agents ${firstId}`);
    await until(
      () =>
        shown().includes("active-first") &&
        shown().includes(`Interrupted · Completed on retry ${secondId.slice(0, 8)}`),
      "the original attempt is still inspectable as interrupted and resolved",
      shown,
    );
    terminal.send("\x1b");
    await predecessor;
    await until(() => !shown().includes("Agents · read-only"), "predecessor view closes", shown);

    const retired = sendCommand("/agents");
    await until(
      () =>
        shown().includes("Active 0") &&
        shown().includes("Issues 0") &&
        shown().includes("◉ All 122"),
      "the workbench opens on All when nothing is active",
      shown,
    );
    terminal.send("2");
    await until(() => shown().includes("◉ Issues 0"), "Issues is empty", shown);
    terminal.send("3");
    await until(() => shown().includes("◉ All 122"), "All returns to settled history", shown);
    terminal.send("g");
    await until(
      () => shown().includes("stopped-history") && shown().includes("cancelled"),
      "All tab lists settled history after all active runs finish",
      shown,
    );
    terminal.send("1");
    await until(
      () => shown().includes("No active child runs"),
      "Active tab is empty after all active runs settle",
      shown,
    );
    terminal.send("\x1b");
    await retired;

    const unreadable = path.join(base, "foreign-owner");
    write(path.join(unreadable, "launch.json"), {
      ...activeLaunch,
      id: "foreign-owner",
      rootId: "foreign-owner",
      owner: "another-native-parent",
    });
    reconcile();
    await until(
      () => shown().includes("Agents: live status unavailable · /agents"),
      "an unreadable run keeps uncertainty in the zero-active strip",
      shown,
    );
    assert.doesNotMatch(shown(), /foreign-owner|unavailable runs/u);
    terminal.setSize(46, 18);
    await until(() => session.lines().length === 18, "resize the uncertain live strip", shown);
    terminal.click(screen, "/agents", "Agents: live status unavailable");
    await until(
      () => shown().includes("◉ All 123") && shown().includes("Issues 1"),
      "uncertainty opens history without steering to the unavailable row",
      shown,
    );
    terminal.click(screen, "Issues 1");
    await until(
      () =>
        shown().includes("◉ Issues 1") &&
        shown().includes("Active 0") &&
        shown().includes("Unavailable (1)") &&
        shown().includes("foreign-owner"),
      "unavailable remains clickable and distinguishable from live work in Issues",
      shown,
    );
    terminal.send("\x1b");
    await until(
      () => shown().includes("Agents: live status unavailable"),
      "return to the strip",
      shown,
    );
    terminal.setSize(100, 32);
    fs.rmSync(unreadable, { recursive: true });
    reconcile();
    await until(() => !shown().includes("Agents:"), "resolved uncertainty clears the strip", shown);

    for (let i = 0; i < 101; i++) {
      publishCacheRun({
        root,
        base,
        owner,
        identity,
        id: `padding-${String(i).padStart(3, "0")}`,
        complete: true,
      });
    }
    const matchingIds = ["zzprefix-first", "zzprefix-second"];
    for (const id of matchingIds) {
      publishCacheRun({ root, base, owner, identity, id, complete: true });
    }
    const matchingFiles = matchingIds.flatMap((id) =>
      ["launch.json", "result.json"].map((file) => path.join(base, id, file)),
    );
    // Hold deferred history batches while the real command resolves the prefix.
    t.mock.timers.enable({ apis: ["setImmediate"] });
    opens?.resetHistory();
    terminal.clear();
    const ambiguous = sendCommand("/agents zzprefix");
    await until(
      () => terminal.text().includes("Ambiguous child run prefix"),
      "all canonical IDs, not just the first 50 cached rows, participate in prefix resolution",
    );
    assert.equal(
      opened().filter((file) => matchingFiles.includes(file)).length,
      0,
      "ambiguity is rejected while both matching rows remain outside the metadata cache",
    );
    await until(() => {
      t.mock.timers.tick(0);
      const historyReads = opened();
      return matchingFiles.every((file) => historyReads.includes(file));
    }, "deferred history batches load both matching rows after prefix resolution");
    t.mock.timers.reset();
    terminal.send("\x1b");
    await ambiguous;

    terminal.clear();
    const missing = sendCommand("/agents missing-run");
    await until(
      () => terminal.text().includes("No child run matches that ID"),
      "missing ID has observer-specific, non-launch wording",
    );
    terminal.send("\x1b");
    await missing;
  },
);

nodeTest(
  "observer surfaces newly launched runs despite silent filesystem hints and late actor publication",
  { timeout: 30000 },
  async (t) => {
    const streams = spy(fs, "watch");
    syncBuiltinESMExports();
    t.after(() => {
      streams.restore();
      syncBuiltinESMExports();
    });

    const { base, owner, terminal, runtime, shown, sendCommand } = await createObserveTuiSession(
      t,
      {
        prefix: "observer-silent-watch-",
        providerName: "observe-silent",
        observerMode: "extension",
        packageFactory: subagents,
      },
    );

    const spawnDummy = () => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
        detached: true,
        stdio: "ignore",
      });
      assert.ok(child.pid !== undefined);
      t.after(() => {
        child.kill("SIGKILL");
      });
      return child.pid;
    };
    const makeLaunch = (id: string, name: string) => ({
      ...usageLaunch(path.join(base, id, "session.jsonl")),
      id,
      rootId: id,
      owner,
      name,
    });

    const run1Id = "silent-run-1";
    const run1 = path.join(base, run1Id);
    const run1Row = "● audit-slice-1 · running";
    const actorLock = path.join(run1, "actor.lock");
    const actorFile = path.join(actorLock, "process.json");
    const resultFile = path.join(run1, "result.json");
    let allowResultHint = false;
    let resultHint = false;
    using watches = trackDirectoryArms(base, {
      allowHint: (directory, file) => {
        if (!allowResultHint || directory !== run1 || file !== "result.json") {
          return false;
        }
        resultHint = true;
        return true;
      },
    });
    const { arms } = watches;
    write(path.join(run1, "launch.json"), makeLaunch(run1Id, "audit-slice-1"), true);
    write(actorFile, {
      ...ownIdentity(spawnDummy()),
      token: "tok-1",
    });
    notifyInventory(base, run1Id);
    await until(
      () => arms.some(({ directory }) => directory === base),
      "launch notification attaches the inventory watch for this fresh session",
      shown,
    );
    await until(
      () => shown().includes("Agents: 1 active") && shown().includes(run1Row),
      "in-process wake shows run-1 immediately despite silent filesystem hints",
      shown,
      3000,
    );

    const scratch = path.join(run1, "scratch");
    write(path.join(scratch, "nested", "result.json"), { scratch: true });
    assert.deepEqual(
      arms.filter(({ directory }) => directory === base),
      [{ directory: base, targets: undefined }],
      "completion and inventory share one root watch",
    );
    const ownerStreams = streams
      .getCalls()
      .filter(
        ({ args: [target] }) =>
          typeof target === "string" && (target === base || target.startsWith(base + path.sep)),
      );
    const darwin = process.platform === "darwin";
    const actorArms = arms.filter(({ directory }) => directory === actorLock);
    assert.equal(actorArms.length, 1, "one watch covers the actor lock");
    assert.ok(
      !darwin || actorArms[0]?.targets?.has(actorFile) === true,
      "Darwin watches the exact process witness",
    );
    assert.ok(
      arms.every(({ directory, targets }) =>
        [directory, ...(targets ?? [])].every(
          (target) => target !== scratch && !target.startsWith(scratch + path.sep),
        ),
      ),
      "watches never enroll scratch paths",
    );
    assert.ok(
      darwin
        ? ownerStreams.length === 0
        : ownerStreams.length > 0 &&
            ownerStreams.every(({ args: [, options] }) => record(options)["recursive"] !== true),
      "the owner never opens a recursive filesystem stream",
    );

    allowResultHint = true;
    write(resultFile, {
      id: run1Id,
      owner,
      status: "completed",
      endedAt: 1,
    });
    await until(
      () => resultHint && !shown().includes("Agents:") && !shown().includes(run1Row),
      "the result hint clears the active strip and stops periodic refresh",
      shown,
      3000,
    );
    allowResultHint = false;

    await waitForCompletionTurn(runtime.session, run1Id);
    const opening = sendCommand("/agents");
    await until(
      () => shown().includes("Agents · read-only"),
      "/agents opens to observe run-2 readiness",
      shown,
      3000,
    );
    const run2Id = "silent-run-2";
    write(path.join(base, run2Id, "launch.json"), makeLaunch(run2Id, "audit-slice-2"), true);
    notifyInventory(base, run2Id);
    await until(
      () => shown().includes("audit-slice-2") && shown().includes("interrupted"),
      "observer caches run-2 as interrupted before actor.lock/process.json exist",
      shown,
      3000,
    );
    terminal.send("\x1b");
    await opening;
    await until(
      () => !shown().includes("Agents · read-only"),
      "/agents closes back to the editor",
      shown,
      3000,
    );
    assert.doesNotMatch(shown(), /Agents:/, "interrupted run-2 stays hidden from the active strip");

    const run3Id = "silent-run-3";
    write(path.join(base, run3Id, "launch.json"), makeLaunch(run3Id, "audit-slice-3"), true);
    write(path.join(base, run2Id, "actor.lock", "process.json"), {
      ...ownIdentity(spawnDummy()),
      token: "tok-2",
    });
    notifyInventory(base, run2Id);
    await until(
      () => shown().includes("Agents: 1 active") && shown().includes("● audit-slice-2 · running"),
      "wake prioritizes run-2 ahead of newly arrived run-3 with no periodic timer",
      shown,
      3000,
    );
  },
);
