import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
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
import { stripTerminalSequences } from "@earendil-works/pi-tui";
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
      assert.equal(syncChecked, true);
      const loaded = loader.getExtensions();
      assert.deepEqual(loaded.errors, []);
      const registered = loaded.extensions.at(0);
      assert.ok(registered !== undefined);

      assert.deepEqual(registered.flags.get("overseer")?.type, "boolean");
      assert.equal(registered.flags.get("overseer")?.default, false);
      for (const command of ["agents", "overseer", "overseer-model", "overseer-judge"]) {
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

      const delegateTool = registered.tools.get("delegate");
      assert.ok(delegateTool?.definition.renderResult !== undefined);
      let invalidated = 0;
      const resultComponent = delegateTool.definition.renderResult(
        { content: [{ type: "text", text: "Receipt body" }], details: {} },
        { expanded: false, isPartial: false },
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
          expanded: false,
          showImages: false,
          isPartial: false,
          keyHint,
          keyText,
        },
      );
      assert.match(
        resultComponent.render(80).map(stripTerminalSequences).join("\n"),
        /Receipt body/,
      );
      assert.equal(invalidated, 0);

      // Emitting session_start completes compact-cards preload so subsequent renders use full preview cards.
      const sessionStartHandlers = registered.handlers.get("session_start") ?? [];
      assert.ok(sessionStartHandlers.length > 0);
      const sessionManager = SessionManager.inMemory(cwd);
      await Promise.all(
        sessionStartHandlers.map((handler) =>
          handler(
            { type: "session_start", reason: "resume" },
            {
              mode: "print",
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
      await Promise.all(
        shutdownHandlers.map((handler) =>
          handler({ type: "session_shutdown", reason: "quit" }, { cwd }),
        ),
      );
    },
  );

  nodeIt(
    "defers heavy agent and intercom execution modules until session_start or activation",
    () => {
      const entryUrl = pathToFileURL(path.join(REPO_ROOT, "src/index.ts")).href;
      const probeScript = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";
import { createFauxCore, createProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const resolved = [];
const hook = registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    resolved.push(result.url);
    return result;
  },
});

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lazy-probe-"));
try {
  const { default: ext } = await import(${JSON.stringify(entryUrl)});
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

  const deferredPatterns = [
    /\\/src\\/agent\\/observe\\.ts$/,
    /\\/src\\/agent\\/observe-screen\\.ts$/,
    /\\/src\\/agent\\/launch\\.ts$/,
    /\\/src\\/agent\\/run-controls\\.ts$/,
    /\\/src\\/agent\\/overseer-parent-skeptic\\.ts$/,
    /\\/src\\/agent\\/saved\\.ts$/,
    /\\/src\\/agent\\/view\\.ts$/,
    /\\/src\\/agent\\/shutdown\\.ts$/,
    /\\/src\\/pi-intercom\\/outbound\\.ts$/,
    /\\/src\\/pi-intercom\\/inspection\\.ts$/,
    /\\/src\\/pi-intercom\\/devices\\.ts$/,
    /\\/src\\/pi-intercom\\/tools\\.ts$/,
  ];
  for (const pattern of deferredPatterns) {
    const hit = resolved.find((url) => pattern.test(url));
    assert.equal(hit, undefined, "must defer " + pattern + " at factory time, got: " + hit);
  }

  const sessionManager = SessionManager.inMemory(tempDir);
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
  try {
    await session.bindExtensions({ mode: "rpc" });
    assert.equal(
      resolved.some((url) => /\\/src\\/agent\\/observe\\.ts$/.test(url)),
      false,
      "observe.ts must stay deferred in non-TUI session_start",
    );
    assert.equal(
      resolved.some((url) => /\\/src\\/agent\\/overseer-parent-skeptic\\.ts$/.test(url)),
      false,
      "overseer-parent-skeptic.ts must stay deferred when overseer is disabled",
    );
    assert.equal(
      resolved.some((url) => /\\/src\\/agent\\/launch\\.ts$/.test(url)),
      false,
      "launch.ts must stay deferred until delegate execution",
    );
    assert.equal(
      resolved.some((url) => /\\/src\\/pi-intercom\\/outbound\\.ts$/.test(url)),
      false,
      "intercom outbound.ts must stay deferred until intercom tool execution",
    );

    const registered = loaded.extensions.at(0);
    assert.ok(registered !== undefined);
    const overseerCommand = registered.commands.get("overseer");
    assert.ok(overseerCommand !== undefined);
    await overseerCommand.handler("on", session.extensionRunner.createCommandContext());
    assert.equal(
      resolved.some((url) => /\\/src\\/agent\\/overseer-parent-skeptic\\.ts$/.test(url)),
      true,
      "overseer-parent-skeptic.ts must load when overseer is enabled",
    );
  } finally {
    await session.abort();
    session.dispose();
  }
} finally {
  hook.deregister();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PI_INTERCOM_RUNTIME_DIR: path.join(os.tmpdir(), `ps-ic-${process.pid}`),
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(
        result.status,
        0,
        `lazy factory probe failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    },
  );
});
