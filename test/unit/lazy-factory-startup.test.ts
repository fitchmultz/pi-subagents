import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import {
  CustomMessageComponent,
  DefaultResourceLoader,
  type ExtensionAPI,
  initTheme,
  keyHint,
  keyText,
  type MessageRenderer,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import extension from "../../src/index.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function resolveTheme(): Theme {
  initTheme("dark");
  let activeTheme: Theme | undefined;
  const probe = new CustomMessageComponent(
    {
      role: "custom",
      customType: "agent-completion",
      content: "theme-probe",
      display: true,
      timestamp: 1,
    },
    (_message, _options, theme) => {
      activeTheme = theme;
      return;
    },
  );
  assert.ok(probe.render(80).length > 0);
  assert.ok(activeTheme !== undefined);
  return activeTheme;
}

function makeTempSessionDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

nodeDescribe("lazy extension factory startup", () => {
  nodeIt(
    "uses native CustomMessageComponent before session_start and upgrades to compact cards on session_start",
    async (t) => {
      assert.equal(extension.constructor.name, "Function");
      const theme = resolveTheme();
      const cwd = makeTempSessionDir(t, "ps-lazy-resume-");
      const messageTypes = [
        "agent-completion",
        "agent-escalation",
        "agent-watchdog",
        "overseer-note",
        "subagent-notify",
        "intercom_message",
        "subagent-human-message",
      ];
      let syncChecked = false;
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: getPiAgentDir(),
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          (pi: ExtensionAPI) => {
            const syncMessageRenderers = new Map<string, MessageRenderer>();
            const registerTool = t.mock.method(pi, "registerTool");
            extension({
              ...pi,
              registerMessageRenderer(customType, renderer) {
                syncMessageRenderers.set(customType, (message, options, renderTheme) =>
                  renderer(
                    {
                      role: "custom",
                      customType: message.customType,
                      content: message.content,
                      display: message.display,
                      timestamp: message.timestamp,
                    },
                    options,
                    renderTheme,
                  ),
                );
                pi.registerMessageRenderer(customType, renderer);
              },
            });

            const renderResult = registerTool.mock.calls
              .map(({ arguments: [tool] }) => tool)
              .find((tool) => tool.name === "delegate")?.renderResult;
            assert.ok(renderResult !== undefined);
            let invalidated = 0;
            const renderReceipt = (expanded: boolean, text = "界界界界\n👩‍💻👩‍💻👩‍💻\none\ntwo\nlast") =>
              renderResult(
                {
                  content: [{ type: "text", text }],
                  details: {},
                },
                { expanded, isPartial: false },
                theme,
                {
                  args: { prompt: "hi" },
                  argsComplete: true,
                  toolCallId: "tc-1",
                  invalidate: () => {
                    invalidated += 1;
                  },
                  lastComponent: undefined,
                  state: {},
                  cwd,
                  isError: false,
                  executionStarted: true,
                  durationMs: 0,
                  outputPad: 1,
                  expanded,
                  showImages: false,
                  isPartial: false,
                  keyHint,
                  keyText,
                },
              );
            const expanded = renderReceipt(true).render(4);
            assert.ok(expanded.every((line) => visibleWidth(line) <= 4));
            assert.deepEqual(expanded.map(stripTerminalSequences), [
              "界界",
              "界界",
              "👩‍💻👩‍💻",
              "👩‍💻",
              "one",
              "two",
              "last",
            ]);
            const collapsed = renderReceipt(false);
            const narrowPreview = collapsed.render(4);
            assert.ok(narrowPreview.every((line) => visibleWidth(line) <= 4));
            assert.deepEqual(narrowPreview.map(stripTerminalSequences), [
              "界界",
              "界界",
              "👩‍💻👩‍💻",
              "👩‍💻",
              "… 3…",
            ]);
            assert.equal(collapsed.render(80).at(-1), theme.fg("dim", "… 1 more lines"));
            for (const sample of ["ASCII text", "界界界界", "👩‍💻👩‍💻", "⌚︎X", "क्‍षX", "क्ष्णX"]) {
              const expandedCard = renderReceipt(true, sample);
              const compactCard = renderReceipt(false, Array<string>(7).fill(sample).join("\n"));
              for (const width of [1, 2, 4, 8]) {
                const lines = expandedCard.render(width);
                assert.ok(lines.length > 0);
                const preview = compactCard.render(width);
                assert.equal(preview.length, 5);
                for (const line of [...lines, ...preview]) {
                  assert.ok(visibleWidth(line) <= width, `${sample} rendered too wide at ${width}`);
                }
              }
            }
            assert.equal(invalidated, 0);

            // Synchronously before import("./shared/compact-cards.ts") can resolve, every
            // registered delegate returns undefined so CustomMessageComponent uses native rendering.
            for (const type of messageTypes) {
              const renderer = syncMessageRenderers.get(type);
              assert.ok(renderer !== undefined, `missing synchronous message renderer ${type}`);
              assert.equal(
                renderer(
                  {
                    role: "custom",
                    customType: type,
                    content: Array.from({ length: 7 }, (_, i) => `line-${i + 1}`).join("\n"),
                    display: true,
                    timestamp: 1,
                  },
                  { expanded: false, outputPad: 1, keyHint, keyText },
                  theme,
                ),
                undefined,
                `expected pre-load message renderer for ${type} to return undefined`,
              );
            }

            const preLoadCard = new CustomMessageComponent(
              {
                role: "custom",
                customType: "agent-completion",
                content: Array.from({ length: 7 }, (_, i) => `line-${i + 1}`).join("\n"),
                display: true,
                timestamp: 1,
              },
              syncMessageRenderers.get("agent-completion"),
            );
            const preLoadText = preLoadCard.render(80).map(stripTerminalSequences).join("\n");
            assert.match(preLoadText, /\[agent-completion\]/);
            assert.match(preLoadText, /line-7/);
            syncChecked = true;
          },
        ],
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      assert.deepEqual(loaded.errors, []);
      assert.equal(syncChecked, true);
      const registered = loaded.extensions.at(0);
      assert.ok(registered !== undefined);

      assert.deepEqual(registered.flags.get("overseer")?.type, "boolean");
      assert.equal(registered.flags.get("overseer")?.default, false);
      for (const command of [
        "agents",
        "peers",
        "overseer",
        "overseer-model",
        "overseer-judge",
        "overseer-reviewer",
      ]) {
        assert.ok(registered.commands.has(command), `missing synchronous command ${command}`);
      }
      for (const type of messageTypes) {
        assert.ok(
          registered.messageRenderers.has(type),
          `missing synchronous message renderer ${type}`,
        );
      }
      for (const tool of ["delegate", "agent_runs", "intercom"]) {
        assert.ok(registered.tools.has(tool), `missing synchronous tool ${tool}`);
      }
      const intercom = registered.tools.get("intercom")?.definition.description ?? "";
      assert.match(intercom, /`send`: wakes idle or steers busy peers/iu);
      assert.match(intercom, /waits through prep\/compaction/iu);
      assert.match(intercom, /never send acknowledgements/iu);
      assert.doesNotMatch(intercom, /immediate steering/iu);

      // Emitting session_start completes compact-cards preload so subsequent renders use full preview cards.
      const sessionStartHandlers = registered.handlers.get("session_start") ?? [];
      assert.ok(sessionStartHandlers.length > 0);
      const sessionManager = SessionManager.inMemory(cwd);
      await Promise.all(
        sessionStartHandlers.map((handler) =>
          handler(
            { type: "session_start", reason: "resume" },
            {
              mode: "tui",
              hasUI: false,
              cwd,
              isIdle: () => true,
              hasPendingMessages: () => false,
              sessionManager,
            },
          ),
        ),
      );
      const postStartRenderer = registered.messageRenderers.get("agent-completion");
      assert.ok(postStartRenderer !== undefined);
      const postStartCard = postStartRenderer(
        {
          role: "custom",
          customType: "agent-completion",
          content: Array.from({ length: 7 }, (_, i) => `row-${i + 1}`).join("\n"),
          display: true,
          timestamp: 1,
        },
        { expanded: false, outputPad: 1, keyHint, keyText },
        theme,
      );
      assert.ok(postStartCard !== undefined);
      const postStartText = postStartCard.render(80).map(stripTerminalSequences).join("\n");
      assert.match(postStartText, /… 3 more lines/);
      assert.doesNotMatch(postStartText, /row-7/);

      const shutdownHandlers = registered.handlers.get("session_shutdown") ?? [];
      assert.ok(shutdownHandlers.length > 0);
      await Promise.all(
        shutdownHandlers.map((handler) =>
          handler({ type: "session_shutdown", reason: "quit" }, { cwd, sessionManager }),
        ),
      );
    },
  );

  nodeIt(
    "warms execution modules after startup, pins them across package replacement, and cancels on shutdown",
    () => {
      const probeScript = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createFauxCore, createProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const mode = process.env.PROBE_MODE;
const stopBeforeWarmup = process.env.STOP_BEFORE_WARMUP === "1";
const deferred = [
  "agent/background-work.ts",
  "agent/parking.ts",
  "agent/session-usage.ts",
  "agent/usage.ts",
  "agent/overseer-evidence.ts",
  "agent/completion-coordinator.ts",
  "agent/launch.ts",
  "agent/run-controls.ts",
  "agent/overseer-parent-skeptic.ts",
  "agent/shutdown.ts",
  "pi-intercom/broker/client.ts",
  "pi-intercom/broker/spawn.ts",
  "pi-intercom/outbound.ts",
  "pi-intercom/inspection.ts",
  "pi-intercom/devices.ts",
  "pi-intercom/tools.ts",
  "pi-intercom/peers.ts",
];
const observer = ["agent/observe.ts", "agent/observe-screen.ts"];
const renderers = ["shared/compact-cards.ts", ...observer];
const expected = ["agent/cwd.ts", ...deferred, ...(mode === "tui" ? renderers : [])];
const evaluated = new Set();
const warmed = Promise.withResolvers();
const missing = (modules) => modules.filter((file) => !evaluated.has(file));
globalThis.moduleEvaluated = (file) => {
  evaluated.add(file);
  if (missing(expected).length === 0) {
    warmed.resolve();
  }
};

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lazy-probe-"));
process.env.PI_CODING_AGENT_DIR = tempDir;
const source = path.join(tempDir, "src");
const modulePath = (file) => path.join(source, file);
try {
  fs.cpSync(path.join(process.cwd(), "src"), source, { recursive: true });
  fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tempDir, "node_modules"));
  for (const file of new Set([...expected, ...renderers])) {
    fs.appendFileSync(modulePath(file), "\\nglobalThis.moduleEvaluated(" + JSON.stringify(file) + ");\\n");
  }
  const { default: ext } = await import(pathToFileURL(modulePath("index.ts")).href);
  const core = createFauxCore({
    api: "anthropic-messages",
    provider: "lazy-probe",
    models: [{ id: "probe-model", reasoning: false }],
  });
  const [model] = core.models;
  const services = await createAgentSessionServices({
    cwd: tempDir,
    agentDir: tempDir,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        ext,
        (pi) => {
          pi.registerProvider(
            createProvider({
              id: core.provider,
              auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
              models: core.models,
              api: { stream: core.stream, streamSimple: core.streamSimple },
            }),
          );
        },
      ],
    },
  });
  const loaded = services.resourceLoader.getExtensions();
  assert.deepEqual(loaded.errors, []);

  assert.deepEqual(
    missing([...deferred, ...renderers]),
    [...deferred, ...renderers],
    "execution modules must stay deferred at factory time",
  );

  const sessionManager = SessionManager.inMemory(tempDir);
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
  try {
    await session.bindExtensions({ mode });
    const delayed = ["agent/overseer-parent-skeptic.ts", "pi-intercom/tools.ts", "pi-intercom/peers.ts", ...observer];
    assert.deepEqual(missing(delayed), delayed, "execution modules warmed during startup");
    if (stopBeforeWarmup) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
      await delay(0);
      assert.deepEqual(missing(delayed), delayed, "warmup ran after shutdown");
    } else {
      const timeout = new AbortController();
      try {
        await Promise.race([warmed.promise, delay(5000, undefined, { signal: timeout.signal })]);
      } finally {
        timeout.abort();
      }
      assert.deepEqual(missing(expected), [], "delayed warmup did not evaluate all execution modules");
      if (mode === "rpc") {
        assert.deepEqual(missing(renderers), renderers, "RPC must not load TUI modules");
      }
      // Atomically replace the package files with modules that fail if evaluated.
      // Nothing in the test imports these modules until after replacement.
      for (const file of expected) {
        const replacement = modulePath(file) + ".replacement";
        fs.writeFileSync(replacement, 'throw new Error("Evaluated replacement for " + import.meta.url);\\n');
        fs.renameSync(replacement, modulePath(file));
      }
      await Promise.all(expected.map((file) => import(pathToFileURL(modulePath(file)).href)));
    }
  } finally {
    await session.abort();
    if (!stopBeforeWarmup) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
    await session.dispose();
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
`;
      for (const [mode, stopBeforeWarmup] of [
        ["rpc", "0"],
        ["tui", "0"],
        ["rpc", "1"],
      ] as const) {
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            PROBE_MODE: mode,
            STOP_BEFORE_WARMUP: stopBeforeWarmup,
            PI_INTERCOM_RUNTIME_DIR: path.join(
              process.env.PI_SUBAGENTS_TEST_SUITE_HOME ?? os.tmpdir(),
              `ps-ic-${process.pid}`,
            ),
          },
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.equal(
          result.status,
          0,
          `${mode} lazy factory probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
        );
      }
    },
  );

  nodeIt(
    "keeps every lazy local import in agent and intercom entrypoints inside session warmup",
    () => {
      const lazyImports = (file: string): string[] => {
        const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
        return [...source.matchAll(/\bimport\("\.\/([^"]+)"\)/g)].map((match) => match[1] ?? "");
      };
      const agentSource = fs.readFileSync(path.join(REPO_ROOT, "src/agent/index.ts"), "utf8");
      const agentTables = agentSource.match(
        /const agentModules = \{[\s\S]*?\};\s*const tuiAgentModules = \{[\s\S]*?\};/,
      );
      assert.ok(agentTables !== null, "expected agentModules and tuiAgentModules tables");
      const warmedAgentImports = [...agentTables[0].matchAll(/\bimport\("\.\/([^"]+)"\)/g)].map(
        (match) => match[1] ?? "",
      );
      assert.deepEqual(lazyImports("src/agent/index.ts"), warmedAgentImports);

      const intercomSource = fs.readFileSync(
        path.join(REPO_ROOT, "src/pi-intercom/index.ts"),
        "utf8",
      );
      const intercomLoader = intercomSource.match(
        /const loadTools = \(\)[\s\S]*?return peersPromise;\s*\};/,
      );
      assert.ok(intercomLoader !== null, "expected intercom loadTools loader");
      const warmedIntercomImports = [
        ...intercomLoader[0].matchAll(/\bimport\("\.\/([^"]+)"\)/g),
      ].map((match) => match[1] ?? "");
      assert.deepEqual(lazyImports("src/pi-intercom/index.ts"), warmedIntercomImports);
    },
  );

  nodeIt(
    "reports warmup failures and retains rejected lazy imports instead of retrying into Jiti partial modules",
    () => {
      const probeScript = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, createProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-warmup-reject-"));
process.env.PI_CODING_AGENT_DIR = tempDir;
const source = path.join(tempDir, "src");
const modulePath = (file) => path.join(source, file);
const agentErrors = [];
const originalConsoleError = console.error;
console.error = (...args) => {
  agentErrors.push(args.map(String).join(" "));
};
try {
  fs.cpSync(path.join(process.cwd(), "src"), source, { recursive: true });
  fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tempDir, "node_modules"));
  const originalLaunch = fs.readFileSync(modulePath("agent/launch.ts"), "utf8");
  const originalTools = fs.readFileSync(modulePath("pi-intercom/tools.ts"), "utf8");
  fs.writeFileSync(
    modulePath("agent/launch.ts"),
    originalLaunch + '\\nthrow new Error("boom-launch-warmup");\\n',
  );
  fs.writeFileSync(
    modulePath("pi-intercom/tools.ts"),
    originalTools + '\\nthrow new Error("boom-intercom-warmup");\\n',
  );

  const core = createFauxCore({
    api: "anthropic-messages",
    provider: "lazy-reject-probe",
    models: [{ id: "probe-model", reasoning: false }],
  });
  const [model] = core.models;
  const services = await createAgentSessionServices({
    cwd: tempDir,
    agentDir: tempDir,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [modulePath("index.ts")],
      extensionFactories: [
        (pi) => {
          pi.registerProvider(
            createProvider({
              id: core.provider,
              auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
              models: core.models,
              api: { stream: core.stream, streamSimple: core.streamSimple },
            }),
          );
        },
      ],
    },
  });
  const loaded = services.resourceLoader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((entry) => entry.tools.has("delegate"));
  assert.ok(ext !== undefined, "expected extension loaded via resource loader");

  const sessionManager = SessionManager.inMemory(tempDir);
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
  try {
    await session.bindExtensions({ mode: "print" });
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !(
        agentErrors.some((line) => line.includes("boom-launch-warmup")) &&
        agentErrors.some((line) => line.includes("boom-intercom-warmup"))
      )
    ) {
      await delay(25);
    }
    assert.ok(
      agentErrors.some(
        (line) =>
          line.includes("boom-launch-warmup") &&
          line.includes("Try /reload in interactive Pi, or restart Pi to retry."),
      ),
      "expected agent warmup failure to be reported, got: " + JSON.stringify(agentErrors),
    );
    assert.ok(
      agentErrors.some(
        (line) =>
          line.includes("boom-intercom-warmup") &&
          line.includes("Try /reload in interactive Pi, or restart Pi to retry."),
      ),
      "expected intercom warmup failure to be reported, got: " + JSON.stringify(agentErrors),
    );

    // Before /reload, repairing files on disk does not clear the retained rejection.
    // Tool calls must still fail with the original error, not use Jiti's partial modules.
    fs.writeFileSync(modulePath("agent/launch.ts"), originalLaunch);
    fs.writeFileSync(modulePath("pi-intercom/tools.ts"), originalTools);

    const delegateTool = ext.tools.get("delegate");
    const intercomTool = ext.tools.get("intercom");
    assert.ok(delegateTool && intercomTool);
    const ctx = {
      mode: "print",
      hasUI: false,
      cwd: tempDir,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager,
    };
    await assert.rejects(
      () => delegateTool.definition.execute("tc-del", { prompt: "hi" }, undefined, undefined, ctx),
      /boom-launch-warmup/,
    );
    await assert.rejects(
      () => intercomTool.definition.execute("tc-ic", { action: "status" }, undefined, undefined, ctx),
      /boom-intercom-warmup/,
    );
  } finally {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
    await session.dispose();
  }
} finally {
  console.error = originalConsoleError;
  fs.rmSync(tempDir, { recursive: true, force: true });
}
`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PI_INTERCOM_RUNTIME_DIR: path.join(
            process.env.PI_SUBAGENTS_TEST_SUITE_HOME ?? os.tmpdir(),
            `ps-ic-reject-${process.pid}`,
          ),
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(
        result.status,
        0,
        `warmup rejection probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    },
  );
});
