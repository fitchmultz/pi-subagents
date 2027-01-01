import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, TuiAltScreen, type TUI } from "@earendil-works/pi-tui";
import { Observer } from "../../src/agent/observe.ts";
import { registerAgentsCommand } from "../../src/agent/observe-command.ts";
import {
  CaptureTerminal,
  observerSettings,
  restoreEnvironment,
} from "./agent-observe-integration.ts";
import { nativeSdkRoot } from "./native-sdk.ts";

export interface ObserveTuiPrepareContext {
  readonly root: string;
  readonly agentDir: string;
  readonly base: string;
  readonly owner: string;
  readonly manager: sdk.SessionManager;
}

export interface ObserveTuiOptions {
  readonly prefix: string;
  readonly providerName: string;
  readonly observerMode: "manual" | "extension";
  readonly packageFactory?: sdk.ExtensionFactory | undefined;
  readonly tuiMode?: "fullscreen" | "regular" | undefined;
  readonly sdkRoot?: string | undefined;
  readonly extraEnv?:
    | Readonly<Record<string, string>>
    | ((root: string) => Readonly<Record<string, string>>)
    | undefined;
  readonly additionalExtensionPaths?: readonly string[] | undefined;
  readonly settingsJson?: Record<string, unknown> | undefined;
  readonly initialScan?: boolean | undefined;
  readonly perSessionServices?: boolean | undefined;
  readonly prepare?: ((ctx: ObserveTuiPrepareContext) => void) | undefined;
  readonly beforeInit?: (() => void) | undefined;
  readonly onBeforeDispose?: (() => Promise<void> | void) | undefined;
  readonly onAfterRestore?: ((root: string) => Promise<void> | void) | undefined;
}

export interface ObserveTuiSession {
  readonly root: string;
  readonly agentDir: string;
  readonly base: string;
  readonly owner: string;
  readonly sdkRoot: string;
  readonly terminal: CaptureTerminal;
  readonly mode: sdk.InteractiveMode;
  readonly runtime: sdk.AgentSessionRuntime;
  readonly view: () => TUI | undefined;
  readonly screen: () => TuiAltScreen;
  readonly ui: () => sdk.ExtensionUIContext | undefined;
  readonly shown: () => string;
  readonly lines: () => string[];
  readonly reconcile: () => void;
  readonly sendCommand: (command: string) => Promise<void>;
  readonly disposeNow: () => Promise<void>;
}

export function visibleText(terminal: CaptureTerminal, view: TUI | undefined): string {
  return view instanceof TuiAltScreen
    ? view.getScreenLines().map(stripTerminalSequences).join("\n")
    : terminal.text();
}

function applyTestEnv(options: {
  readonly root: string;
  readonly agentDir: string;
  readonly sdkRoot: string;
  readonly runtimeDir: string | undefined;
  readonly extraEnv: ObserveTuiOptions["extraEnv"];
}): Record<string, string | undefined> {
  const prior: Record<string, string | undefined> = {
    PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
    PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    ...(options.runtimeDir !== undefined
      ? { PI_INTERCOM_RUNTIME_DIR: process.env["PI_INTERCOM_RUNTIME_DIR"] }
      : {}),
  };
  process.env["PI_PACKAGE_DIR"] = options.sdkRoot;
  process.env["PI_CODING_AGENT_DIR"] = options.agentDir;
  if (options.runtimeDir !== undefined) {
    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(options.runtimeDir, "ic");
  }
  const extra =
    typeof options.extraEnv === "function" ? options.extraEnv(options.root) : options.extraEnv;
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      prior[key] = process.env[key];
      process.env[key] = value;
    }
  }
  return prior;
}

export async function createObserveTuiSession(
  t: TestContext,
  options: ObserveTuiOptions,
): Promise<ObserveTuiSession> {
  const sdkRoot = options.sdkRoot ?? nativeSdkRoot(process.env["PI_SINGLE_AGENT_TEST_SDK"]);
  const parentDir = process.env["HOME"] ?? os.tmpdir();
  const root = fs.mkdtempSync(path.join(parentDir, options.prefix));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  const runtimeBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const runtimeDir =
    process.env["PI_INTERCOM_RUNTIME_DIR"] === undefined
      ? fs.mkdtempSync(path.join(runtimeBase, "obs-ic-"))
      : undefined;
  const prior = applyTestEnv({ root, agentDir, sdkRoot, runtimeDir, extraEnv: options.extraEnv });

  if (options.settingsJson !== undefined) {
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ ...observerSettings, ...options.settingsJson }),
    );
  }

  const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
  const owner = manager.getSessionId();
  const base = path.join(agentDir, "sessions/agent-runs", owner);
  options.prepare?.({ root, agentDir, base, owner, manager });

  const faux = fauxProvider({
    provider: options.providerName,
    models: [{ id: "native-observe", reasoning: false }],
  });

  let view: TUI | undefined;
  let ui: sdk.ExtensionUIContext | undefined;
  let observer: Observer | undefined;

  const extensionFactory = (pi: sdk.ExtensionAPI): void => {
    if (options.observerMode === "manual") {
      registerAgentsCommand(pi, () => observer);
      pi.on("session_start", (_event, ctx) => {
        observer = new Observer(ctx, base, () => undefined);
        if (options.initialScan !== false) {
          observer.scan();
        }
        ui = ctx.ui;
        ctx.ui.setWidget("test-observer-screen", (tui) => {
          view = tui;
          return new Container();
        });
      });
      pi.on("session_shutdown", () => observer?.dispose());
      return;
    }
    pi.on("session_start", (_event, ctx) => {
      ui = ctx.ui;
      ctx.ui.setWidget("test-observer-screen", (tui) => {
        view = tui;
        return new Container();
      });
    });
  };

  const additionalExtensionPaths =
    options.observerMode === "extension" && options.packageFactory === undefined
      ? [path.resolve("src/index.ts"), ...(options.additionalExtensionPaths ?? [])]
      : [...(options.additionalExtensionPaths ?? [])];

  const buildServices = async (): Promise<sdk.AgentSessionServices> => {
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    if (options.additionalExtensionPaths === undefined) {
      modelRuntime.registerNativeProvider(faux.provider);
    }
    const settingsManager =
      options.settingsJson !== undefined
        ? sdk.SettingsManager.create(root, agentDir)
        : sdk.SettingsManager.inMemory(observerSettings);
    const services = await sdk.createAgentSessionServices({
      cwd: root,
      agentDir,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noThemes: true,
        noPromptTemplates: true,
        ...(additionalExtensionPaths.length > 0 ? { additionalExtensionPaths } : {}),
        extensionFactories:
          options.packageFactory === undefined
            ? [extensionFactory]
            : [options.packageFactory, extensionFactory],
      },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    return services;
  };

  const sharedServices = options.perSessionServices === true ? undefined : await buildServices();
  const runtime = await sdk.createAgentSessionRuntime(
    async ({ sessionManager, sessionStartEvent }) => {
      const services = sharedServices ?? (await buildServices());
      return {
        ...(await sdk.createAgentSessionFromServices({
          services,
          sessionManager,
          ...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
          model: faux.getModel(),
        })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    { cwd: root, agentDir, sessionManager: manager },
  );

  const terminal = new CaptureTerminal();
  const mode = new sdk.InteractiveMode(runtime, {
    terminal,
    tuiMode: options.tuiMode ?? "fullscreen",
    initialThemeSetting: "dark",
  });

  let disposed = false;
  const disposeNow = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    try {
      await runtime.dispose();
    } finally {
      await Promise.try(() => mode.stop());
    }
  };

  t.after(async () => {
    try {
      await options.onBeforeDispose?.();
    } finally {
      try {
        await disposeNow();
      } finally {
        restoreEnvironment(prior);
        if (runtimeDir !== undefined) {
          fs.rmSync(runtimeDir, { recursive: true, force: true });
        }
        if (options.onAfterRestore !== undefined) {
          await options.onAfterRestore(root);
        } else {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });

  options.beforeInit?.();
  await mode.init();

  const screen = (): TuiAltScreen => {
    assert.ok(view instanceof TuiAltScreen, "expected fullscreen TuiAltScreen");
    return view;
  };
  const lines = (): string[] => screen().getScreenLines().map(stripTerminalSequences);
  const shown = (): string => visibleText(terminal, view);

  return {
    root,
    agentDir,
    base,
    owner,
    sdkRoot,
    terminal,
    mode,
    runtime,
    view: () => view,
    screen,
    ui: () => ui,
    shown,
    lines,
    reconcile: () => {
      assert.ok(observer !== undefined, "manual observer is initialized");
      observer.scan();
    },
    sendCommand: (command: string): Promise<void> => {
      const done = mode.getUserInput().then((text) => runtime.session.prompt(text));
      terminal.send(command);
      terminal.send("\r");
      return done;
    },
    disposeNow,
  };
}
