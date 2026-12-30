import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Launch } from "../../src/agent/contracts.ts";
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
  readonly rawHistory: boolean[];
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
  const rawHistory: boolean[] = [];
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
      rawHistory.push(enabled);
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
    rawHistory,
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
  t.after(() => {
    if (previous === undefined) {
      delete process.env["NO_COLOR"];
    } else {
      process.env["NO_COLOR"] = previous;
    }
  });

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

nodeTest(
  "observe-cli honors NO_COLOR per no-color.org by omitting ANSI style escapes when non-empty",
  { timeout: 20_000 },
  async (t) => {
    const withDefaultColor = await captureRenderedFrame(t, undefined);
    assert.match(
      withDefaultColor,
      ANSI_STYLE_SGR_RE,
      "unset NO_COLOR should render ANSI color/style SGR codes",
    );

    const withEmptyNoColor = await captureRenderedFrame(t, "");
    assert.match(
      withEmptyNoColor,
      ANSI_STYLE_SGR_RE,
      "empty NO_COLOR should keep colors enabled per no-color.org",
    );

    const withNoColor = await captureRenderedFrame(t, "1");
    assert.doesNotMatch(
      withNoColor,
      ANSI_STYLE_SGR_RE,
      "non-empty NO_COLOR must omit all ANSI color and style SGR codes",
    );
  },
);

nodeTest(
  "waitForKeypress restores terminal state on SIGHUP and handles SIGTSTP/SIGCONT cleanly",
  { timeout: 10_000 },
  async (t) => {
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      // SIGHUP exits cleanly and restores raw mode + listeners.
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

      // SIGTSTP restores terminal state before suspending; SIGCONT re-enters raw mode.
      const events: string[] = [];
      t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
        if (signal === "SIGTSTP") {
          events.push(
            `kill:${pid}:${signal}:raw=${String(terminal.isRaw())}:paused=${String(terminal.stdin.isPaused())}`,
          );
        }
        return true;
      });

      const suspendRun = runAgyObserveCli(["--wait-on-empty"]);
      let settled = false;
      try {
        assert.equal(terminal.isRaw(), true);
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);

        process.emit("SIGTSTP");
        assert.deepEqual(events, [`kill:${process.pid}:SIGTSTP:raw=false:paused=true`]);
        assert.equal(terminal.isRaw(), false);
        assert.equal(terminal.stdin.isPaused(), true);
        assert.equal(process.listenerCount("SIGTSTP"), baseline["SIGTSTP"]);
        assert.equal(process.listenerCount("SIGCONT"), (baseline["SIGCONT"] ?? 0) + 1);

        process.emit("SIGCONT");
        assert.equal(terminal.isRaw(), true);
        assert.equal(terminal.stdin.isPaused(), false);
        assert.equal(process.listenerCount("SIGTSTP"), (baseline["SIGTSTP"] ?? 0) + 1);
        assert.equal(process.listenerCount("SIGCONT"), baseline["SIGCONT"]);

        process.emit("SIGHUP");
        assert.equal(await suspendRun, 0);
        settled = true;
        assert.equal(terminal.isRaw(), false);
        assert.equal(terminal.stdin.isPaused(), true);
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        if (!settled) {
          process.emit("SIGHUP");
          await suspendRun;
        }
      }
    } finally {
      terminal.restore();
    }
  },
);

nodeTest(
  "openObserverScreen restores terminal on SIGHUP and suspends/redraws across SIGTSTP/SIGCONT",
  { timeout: 15_000 },
  async (t) => {
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      // SIGHUP exits alt screen, shows cursor, restores raw mode, and cleans up signal listeners.
      const hupRun = runAgyObserveCli(["--owner", TEST_OWNER]);
      let hupSettled = false;
      try {
        await waitFor(
          () => terminal.output().includes(ENTER_ALT_SCREEN) && terminal.isRaw(),
          "observer screen startup for SIGHUP",
        );
        terminal.clearOutput();
        process.emit("SIGHUP");
        assert.equal(await hupRun, 0);
        hupSettled = true;
        assert.equal(terminal.isRaw(), false);
        assert.ok(terminal.output().includes(EXIT_ALT_SCREEN), "SIGHUP must exit alternate screen");
        assert.ok(terminal.output().includes(SHOW_CURSOR), "SIGHUP must restore cursor visibility");
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        if (!hupSettled) {
          process.emit("SIGHUP");
          await hupRun;
        }
      }

      if (process.platform === "win32") {
        return;
      }

      const events: string[] = [];
      t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
        if (signal === "SIGTSTP") {
          events.push(
            `kill:${pid}:${signal}:raw=${String(terminal.isRaw())}:exitedAlt=${String(terminal.output().includes(EXIT_ALT_SCREEN))}`,
          );
        }
        return true;
      });

      terminal.clearOutput();
      const suspendRun = runAgyObserveCli(["--owner", TEST_OWNER]);
      let suspendSettled = false;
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

        // SIGCONT re-enters alt screen, re-enables raw mode, and redraws the screen.
        terminal.clearOutput();
        process.emit("SIGCONT");
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen redraw after SIGCONT",
        );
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

        // Clean exit via SIGHUP leaves zero leaked signal listeners.
        process.emit("SIGHUP");
        assert.equal(await suspendRun, 0);
        suspendSettled = true;
        assert.equal(terminal.isRaw(), false);
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        if (!suspendSettled) {
          process.emit("SIGHUP");
          await suspendRun;
        }
      }
    } finally {
      terminal.restore();
    }
  },
);

nodeTest(
  "observe-cli NO_COLOR omits ANSI style escapes for a non-empty run with Reading scrollbar",
  { timeout: 20_000 },
  async (t) => {
    const sentinel = "NO_COLOR_READING_SENTINEL";
    const body = Array.from({ length: 40 }, (_, index) => `${sentinel} line ${index + 1}`).join(
      "\n",
    );
    seedSettledRun(t, TEST_OWNER, "no-color-reading-run", body);

    const ready = (output: string): boolean => output.includes(sentinel) && output.includes("┃");
    const withColor = await captureRenderedFrame(t, undefined, ["no-color-reading-run"], ready);
    assert.match(
      withColor,
      ANSI_STYLE_SGR_RE,
      "unset NO_COLOR should render ANSI color/style SGR codes for a non-empty run",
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

nodeTest(
  "SIGTSTP restores terminal before detaching handler, resumes on kill error, and ignores SIGINT while suspended",
  { timeout: 15_000 },
  async (t) => {
    if (process.platform === "win32") {
      return;
    }
    const baseline = signalCounts();
    const terminal = await attachFakeTerminal(t);

    try {
      let killMode: "noop" | "throw" = "noop";
      const killEvents: string[] = [];
      t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
        if (signal === "SIGTSTP") {
          killEvents.push(
            `kill:${pid}:raw=${String(terminal.isRaw())}:tstpListeners=${String(process.listenerCount("SIGTSTP"))}`,
          );
          if (killMode === "throw") {
            throw new Error("kill EPERM");
          }
        }
        return true;
      });

      const trackRun = (
        run: Promise<number>,
      ): { readonly promise: Promise<number>; readonly isSettled: () => boolean } => {
        let settled = false;
        const promise = run.finally(() => {
          settled = true;
        });
        return { promise, isSettled: () => settled };
      };

      // 1. waitForKeypress: ordering during restore, SIGINT ignored while suspended, resume on kill error.
      const waitRun = trackRun(runAgyObserveCli(["--wait-on-empty"]));
      try {
        assert.equal(terminal.isRaw(), true);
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
        assert.deepEqual(killEvents, [
          `kill:${process.pid}:raw=false:tstpListeners=${String(baseline["SIGTSTP"] ?? 0)}`,
        ]);

        // SIGINT while suspended must be ignored.
        process.emit("SIGINT");
        await setImmediate();
        assert.equal(
          waitRun.isSettled(),
          false,
          "SIGINT while suspended must not terminate waitForKeypress",
        );
        assert.equal(terminal.isRaw(), false);

        // SIGCONT resumes raw mode cleanly.
        process.emit("SIGCONT");
        assert.equal(waitRun.isSettled(), false);
        assert.equal(terminal.isRaw(), true);
        assert.equal(terminal.stdin.isPaused(), false);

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
        assert.deepEqual(signalCounts(), baseline);
      } finally {
        terminal.setRawModeHook(undefined);
        if (!waitRun.isSettled()) {
          process.emit("SIGHUP");
          await waitRun.promise;
        }
      }

      // 2. openObserverScreen: SIGINT ignored while suspended and TUI resumes on failed kill("SIGTSTP").
      killMode = "noop";
      killEvents.length = 0;
      terminal.clearOutput();
      const screenRun = trackRun(runAgyObserveCli(["--owner", TEST_OWNER]));
      try {
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen startup for SIGINT/kill-error test",
        );

        // Suspend and send SIGINT while suspended.
        terminal.clearOutput();
        process.emit("SIGTSTP");
        assert.equal(terminal.isRaw(), false);
        process.emit("SIGINT");
        await setImmediate();
        assert.equal(
          screenRun.isSettled(),
          false,
          "SIGINT while suspended must not close observer screen",
        );

        // Resume with SIGCONT and verify redraw.
        terminal.clearOutput();
        process.emit("SIGCONT");
        await waitFor(
          () =>
            terminal.output().includes(ENTER_ALT_SCREEN) && terminal.output().includes("Agents"),
          "observer screen redraw after SIGCONT following ignored SIGINT",
        );
        assert.equal(screenRun.isSettled(), false);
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

        // SIGINT after resume closes cleanly.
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
