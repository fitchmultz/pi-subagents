import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { runAgyObserveCli } from "../../src/pi-intercom/agy/observe-cli.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { waitFor } from "../support/native-readiness.ts";

const TEST_OWNER = "agy-12345678-1234-1234-1234-123456789abc";
const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const SHOW_CURSOR = "\x1b[?25h";
// Match SGR sequences other than bare reset (\x1b[0m or \x1b[m), i.e. colors, bold, italic, inverse, dim.
const ANSI_STYLE_SGR_RE = /\x1b\[(?!0?m)[0-9;]+m/;

interface FakeTerminalHarness {
  readonly stdin: PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (enabled: boolean) => void;
  };
  readonly output: () => string;
  readonly clearOutput: () => void;
  readonly isRaw: () => boolean;
  readonly setRawModeHook: (hook: ((enabled: boolean) => void) | undefined) => void;
  readonly restore: () => void;
}

async function attachFakeTerminal(t: TestContext): Promise<FakeTerminalHarness> {
  // Let node:test flush any queued reporter lines before intercepting process.stdout.write.
  await setImmediate();
  const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
  assert.ok(originalStdin);
  let raw = false;
  let captured = "";
  let restored = false;
  let rawModeHook: ((enabled: boolean) => void) | undefined;

  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean): void {
      rawModeHook?.(enabled);
      raw = enabled;
      stdin.isRaw = enabled;
    },
  });

  Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
  const stdoutMock = t.mock.method(
    process.stdout,
    "write",
    (chunk: string | Uint8Array): boolean => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
  );

  const restore = (): void => {
    if (restored) {
      return;
    }
    restored = true;
    rawModeHook = undefined;
    stdoutMock.mock.restore();
    Object.defineProperty(process, "stdin", originalStdin);
    stdin.destroy();
  };
  t.after(restore);

  return {
    stdin,
    output: () => captured,
    clearOutput: () => {
      captured = "";
    },
    isRaw: () => raw,
    setRawModeHook: (hook) => {
      rawModeHook = hook;
    },
    restore,
  };
}

function trackRun(run: Promise<number>): {
  readonly promise: Promise<number>;
  readonly isSettled: () => boolean;
} {
  let settled = false;
  const promise = run.finally(() => {
    settled = true;
  });
  return { promise, isSettled: () => settled };
}

function signalCounts(): Readonly<Record<string, number>> {
  const names =
    process.platform === "win32"
      ? (["SIGINT", "SIGTERM", "SIGHUP"] as const)
      : (["SIGINT", "SIGTERM", "SIGHUP", "SIGTSTP", "SIGCONT"] as const);
  const counts: Record<string, number> = {};
  for (const name of names) {
    counts[name] = process.listenerCount(name);
  }
  return counts;
}

function seedSettledRun(t: TestContext, owner: string, id: string, text: string): void {
  const base = ownerDirectory(path.resolve(getPiAgentDir()), owner);
  const dir = path.join(base, id);
  const sessionFile = path.join(dir, "session.jsonl");
  const createdAt = Date.now() - 5_000;
  const launch: Launch = {
    ...usageLaunch(sessionFile),
    id,
    rootId: id,
    owner,
    name: id,
    sessionId: `session-${id}`,
    createdAt,
    provider: "hosted",
    model: "alpha",
    thinking: "high",
    cwd: base,
  };
  write(path.join(dir, "launch.json"), launch);
  const records = [
    JSON.stringify({ type: "session", id: `session-${id}`, version: 3 }),
    JSON.stringify({
      type: "message",
      id: `m-${id}`,
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text }], timestamp: createdAt },
    }),
  ];
  fs.writeFileSync(sessionFile, `${records.join("\n")}\n`);
  write(path.join(dir, "result.json"), {
    id,
    owner,
    status: "completed",
    endedAt: createdAt + 1_000,
    telemetry: { turns: 1, compactions: 0, costUsd: 0.01 },
  });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function captureRenderedFrame(
  t: TestContext,
  noColorValue: string | undefined,
  extraArgs: readonly string[] = [],
  ready: (output: string) => boolean = (output) => output.includes("Agents"),
): Promise<string> {
  const previous = process.env["NO_COLOR"];
  if (noColorValue === undefined) {
    delete process.env["NO_COLOR"];
  } else {
    process.env["NO_COLOR"] = noColorValue;
  }

  const terminal = await attachFakeTerminal(t);
  let settled = false;
  const running = runAgyObserveCli(["--owner", TEST_OWNER, ...extraArgs]);
  try {
    await waitFor(
      () => terminal.output().includes(ENTER_ALT_SCREEN) && ready(terminal.output()),
      "observer screen initial frame",
    );
    const rendered = terminal.output();
    process.emit("SIGHUP");
    assert.equal(await running, 0);
    settled = true;
    return rendered;
  } finally {
    if (!settled) {
      process.emit("SIGHUP");
      await running;
    }
    terminal.restore();
    if (previous === undefined) {
      delete process.env["NO_COLOR"];
    } else {
      process.env["NO_COLOR"] = previous;
    }
  }
}

nodeTest("standalone cold observer defaults to a live child beyond the first batch", async (t) => {
  for (let index = 0; index < 50; index++) {
    seedSettledRun(t, TEST_OWNER, `archive-${index}`, "COLD_ARCHIVE_JOURNAL");
  }
  const id = "zz-standalone-cold";
  seedSettledRun(t, TEST_OWNER, id, "COLD_STANDALONE_JOURNAL");
  const dir = path.join(ownerDirectory(path.resolve(getPiAgentDir()), TEST_OWNER), id);
  fs.rmSync(path.join(dir, "result.json"));
  write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: id });
  for (const args of [[], [id]]) {
    const output = await captureRenderedFrame(
      t,
      "1",
      args,
      (frame) => frame.includes("◉ Active 1") && frame.includes("COLD_STANDALONE_JOURNAL"),
    );
    assert.doesNotMatch(
      output,
      /COLD_ARCHIVE_JOURNAL/u,
      "cold open did not hydrate a stale reading",
    );
  }
});

nodeTest(
  "standalone history drains and shows all saved rows without a recovery tick",
  async (t) => {
    for (let index = 0; index < 102; index += 1) {
      seedSettledRun(t, TEST_OWNER, `archive-${index}`, "Saved reply");
    }
    t.mock.timers.enable({ apis: ["setInterval"] });
    const terminal = await attachFakeTerminal(t);
    const running = trackRun(runAgyObserveCli(["--owner", TEST_OWNER]));
    try {
      await waitFor(
        () => terminal.output().includes(ENTER_ALT_SCREEN) && terminal.isRaw(),
        "standalone terminal and initial frame",
      );
      await waitFor(() => terminal.output().includes("[1/102]"), "full archive in the inspector");
      terminal.stdin.write("q");
      assert.equal(await running.promise, 0);
      assert.equal(terminal.isRaw(), false);
    } finally {
      if (!running.isSettled()) {
        process.emit("SIGHUP");
        await running.promise;
      }
      terminal.restore();
    }
  },
);

nodeTest(
  "observe-cli honors NO_COLOR per no-color.org across workbench and Reading scrollbar",
  { timeout: 20_000 },
  async (t) => {
    const sentinel = "NO_COLOR_READING_SENTINEL";
    const body = Array.from({ length: 40 }, (_, index) => `${sentinel} line ${index + 1}`).join(
      "\n",
    );
    seedSettledRun(t, TEST_OWNER, "no-color-reading-run", body);

    const ready = (output: string): boolean => output.includes(sentinel) && output.includes("┃");
    const withDefaultColor = await captureRenderedFrame(
      t,
      undefined,
      ["no-color-reading-run"],
      ready,
    );
    assert.match(
      withDefaultColor,
      ANSI_STYLE_SGR_RE,
      "unset NO_COLOR should render ANSI color/style SGR codes",
    );

    const withEmptyNoColor = await captureRenderedFrame(t, "", ["no-color-reading-run"], ready);
    assert.match(
      withEmptyNoColor,
      ANSI_STYLE_SGR_RE,
      "empty NO_COLOR should keep colors enabled per no-color.org",
    );

    const withNoColor = await captureRenderedFrame(t, "1", ["no-color-reading-run"], ready);
    assert.ok(withNoColor.includes(sentinel), "non-empty run transcript must render");
    assert.ok(withNoColor.includes("┃"), "Reading ScrollView scrollbar thumb must render");
    assert.doesNotMatch(
      withNoColor,
      ANSI_STYLE_SGR_RE,
      "non-empty NO_COLOR must omit all ANSI SGR codes including Reading scrollbar styles",
    );
  },
);

nodeTest(
  "waitForKeypress restores terminal on SIGHUP and handles SIGTSTP, SIGCONT, SIGINT, and kill errors",
  { timeout: 15_000 },
  async (t) => {
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      const hupRun = runAgyObserveCli(["--wait-on-empty"]);
      assert.equal(terminal.isRaw(), true);
      process.emit("SIGHUP");
      assert.equal(await hupRun, 0);
      assert.equal(terminal.isRaw(), false);
      assert.equal(terminal.stdin.isPaused(), true);
      assert.deepEqual(signalCounts(), baseline);

      if (process.platform === "win32") {
        return;
      }

      let killMode: "noop" | "throw" = "noop";
      const events: string[] = [];
      t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
        if (signal === "SIGTSTP") {
          events.push(
            `kill:${pid}:${signal}:raw=${String(terminal.isRaw())}:paused=${String(terminal.stdin.isPaused())}:tstpListeners=${String(process.listenerCount("SIGTSTP"))}`,
          );
          if (killMode === "throw") {
            throw new Error("kill EPERM");
          }
        }
        return true;
      });

      const waitRun = trackRun(runAgyObserveCli(["--wait-on-empty"]));
      try {
        assert.equal(terminal.isRaw(), true);
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);

        let tstpCountDuringRestore = -1;
        let nestedEmitted = false;
        terminal.setRawModeHook((enabled) => {
          if (!enabled && !nestedEmitted) {
            nestedEmitted = true;
            tstpCountDuringRestore = process.listenerCount("SIGTSTP");
            // Nested SIGTSTP while restoring must be ignored instead of re-entering or suspending early.
            process.emit("SIGTSTP");
          }
        });

        process.emit("SIGTSTP");
        terminal.setRawModeHook(undefined);
        assert.equal(
          tstpCountDuringRestore,
          (baseline["SIGTSTP"] ?? 0) + 1,
          "SIGTSTP listener must remain attached until onSuspend finishes restoring terminal",
        );
        assert.deepEqual(events, [
          `kill:${process.pid}:SIGTSTP:raw=false:paused=true:tstpListeners=${String(baseline["SIGTSTP"] ?? 0)}`,
        ]);
        assert.equal(terminal.isRaw(), false);
        assert.equal(terminal.stdin.isPaused(), true);
        assert.equal(process.listenerCount("SIGTSTP"), baseline["SIGTSTP"]);
        assert.equal(process.listenerCount("SIGCONT"), (baseline["SIGCONT"] ?? 0) + 1);

        // SIGINT while suspended must be ignored.
        process.emit("SIGINT");
        await setImmediate();
        assert.equal(
          waitRun.isSettled(),
          false,
          "SIGINT while suspended must not terminate waitForKeypress",
        );
        assert.equal(terminal.isRaw(), false);

        // SIGCONT re-enters raw mode cleanly.
        process.emit("SIGCONT");
        assert.equal(waitRun.isSettled(), false);
        assert.equal(terminal.isRaw(), true);
        assert.equal(terminal.stdin.isPaused(), false);
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);
        assert.equal(process.listenerCount("SIGCONT"), baseline["SIGCONT"]);

        // Failed process.kill("SIGTSTP") must call onResume() before rethrowing.
        killMode = "throw";
        assert.throws(() => {
          process.emit("SIGTSTP");
        }, /kill EPERM/);
        assert.equal(terminal.isRaw(), true, "failed SIGTSTP re-raise must resume raw mode");
        assert.equal(terminal.stdin.isPaused(), false, "failed SIGTSTP re-raise must resume stdin");
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);
        assert.equal(process.listenerCount("SIGCONT"), baseline["SIGCONT"]);

        // SIGINT after resume terminates cleanly.
        process.emit("SIGINT");
        assert.equal(await waitRun.promise, 0);
        assert.equal(terminal.isRaw(), false);
        assert.equal(terminal.stdin.isPaused(), true);
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        terminal.setRawModeHook(undefined);
        if (!waitRun.isSettled()) {
          process.emit("SIGHUP");
          await waitRun.promise;
        }
      }
    } finally {
      terminal.restore();
    }
  },
);

nodeTest(
  "openObserverScreen restores terminal on SIGHUP and handles SIGTSTP, Ctrl+Z, SIGCONT, SIGINT, and kill errors",
  { timeout: 15_000 },
  async (t) => {
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      const hupRun = trackRun(runAgyObserveCli(["--owner", TEST_OWNER]));
      try {
        await waitFor(
          () => terminal.output().includes(ENTER_ALT_SCREEN) && terminal.isRaw(),
          "observer screen startup for SIGHUP",
        );
        terminal.clearOutput();
        process.emit("SIGHUP");
        assert.equal(await hupRun.promise, 0);
        assert.equal(terminal.isRaw(), false);
        assert.ok(terminal.output().includes(EXIT_ALT_SCREEN), "SIGHUP must exit alternate screen");
        assert.ok(terminal.output().includes(SHOW_CURSOR), "SIGHUP must restore cursor visibility");
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        if (!hupRun.isSettled()) {
          process.emit("SIGHUP");
          await hupRun.promise;
        }
      }

      if (process.platform === "win32") {
        return;
      }

      let killMode: "noop" | "throw" = "noop";
      const events: string[] = [];
      t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
        if (signal === "SIGTSTP") {
          events.push(
            `kill:${pid}:${signal}:raw=${String(terminal.isRaw())}:exitedAlt=${String(terminal.output().includes(EXIT_ALT_SCREEN))}`,
          );
          if (killMode === "throw") {
            throw new Error("kill EPERM");
          }
        }
        return true;
      });

      terminal.clearOutput();
      const screenRun = trackRun(runAgyObserveCli(["--owner", TEST_OWNER]));
      try {
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen startup for SIGTSTP/SIGCONT",
        );

        // External SIGTSTP restores terminal before re-raising SIGTSTP without dumping scrollback.
        terminal.clearOutput();
        process.emit("SIGTSTP");
        assert.deepEqual(events, [`kill:${process.pid}:SIGTSTP:raw=false:exitedAlt=true`]);
        assert.equal(terminal.isRaw(), false);
        assert.equal(process.listenerCount("SIGTSTP"), baseline["SIGTSTP"]);
        assert.ok(
          terminal.output().includes(SHOW_CURSOR),
          "SIGTSTP must restore cursor visibility",
        );
        assert.equal(
          terminal.output().includes("Agents"),
          false,
          "SIGTSTP must preserve screen without dumping rendered document to primary scrollback",
        );

        // SIGINT while suspended must be ignored.
        process.emit("SIGINT");
        await setImmediate();
        assert.equal(
          screenRun.isSettled(),
          false,
          "SIGINT while suspended must not close observer screen",
        );

        // SIGCONT re-enters alt screen, re-enables raw mode, and redraws the screen.
        terminal.clearOutput();
        process.emit("SIGCONT");
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen redraw after SIGCONT",
        );
        assert.equal(screenRun.isSettled(), false);
        assert.equal(terminal.isRaw(), true);
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);

        // Ctrl+Z (0x1a) in raw mode also triggers clean suspend and SIGCONT redraw.
        terminal.clearOutput();
        terminal.stdin.write("\x1a");
        await waitFor(() => events.length === 2, "Ctrl+Z suspend trigger");
        assert.equal(events[1], `kill:${process.pid}:SIGTSTP:raw=false:exitedAlt=true`);
        assert.equal(terminal.isRaw(), false);

        terminal.clearOutput();
        process.emit("SIGCONT");
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen redraw after Ctrl+Z SIGCONT",
        );
        assert.equal(terminal.isRaw(), true);

        // Failed process.kill("SIGTSTP") must restore the TUI instead of leaving it wedged.
        terminal.clearOutput();
        killMode = "throw";
        assert.throws(() => {
          process.emit("SIGTSTP");
        }, /kill EPERM/);
        assert.equal(terminal.isRaw(), true, "failed SIGTSTP re-raise must restart TUI raw mode");
        assert.ok(
          terminal.output().includes(ENTER_ALT_SCREEN),
          "failed SIGTSTP re-raise must re-enter alternate screen",
        );
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);
        assert.equal(process.listenerCount("SIGCONT"), baseline["SIGCONT"]);

        // SIGINT after resume closes cleanly with zero leaked signal listeners.
        process.emit("SIGINT");
        assert.equal(await screenRun.promise, 0);
        assert.equal(terminal.isRaw(), false);
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        if (!screenRun.isSettled()) {
          process.emit("SIGHUP");
          await screenRun.promise;
        }
      }
    } finally {
      terminal.restore();
    }
  },
);

nodeTest(
  "openObserverScreen survives SIGHUP EIO during setRawMode and cleans up on startup failure",
  { timeout: 15_000 },
  async (t) => {
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      // SIGHUP when setRawMode(false) throws EIO still resolves and removes all signal listeners.
      const hupRun = runAgyObserveCli(["--owner", TEST_OWNER]);
      let settled = false;
      try {
        await waitFor(
          () => terminal.output().includes(ENTER_ALT_SCREEN) && terminal.isRaw(),
          "observer screen startup for SIGHUP EIO",
        );
        terminal.setRawModeHook((enabled) => {
          if (!enabled) {
            throw Object.assign(new Error("read EIO"), { code: "EIO" });
          }
        });
        process.emit("SIGHUP");
        assert.equal(await hupRun, 0);
        settled = true;
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        terminal.setRawModeHook(undefined);
        if (!settled) {
          process.emit("SIGHUP");
          await hupRun;
        }
      }

      // Startup failure in tui.start() tears down watchers/listeners and rejects cleanly.
      terminal.setRawModeHook((enabled) => {
        if (enabled) {
          throw Object.assign(new Error("ENOTTY"), { code: "ENOTTY" });
        }
      });
      await assert.rejects(runAgyObserveCli(["--owner", TEST_OWNER]), /ENOTTY/);
      terminal.setRawModeHook(undefined);
      assert.deepEqual(signalCounts(), baseline);
    } finally {
      terminal.restore();
    }
  },
);
