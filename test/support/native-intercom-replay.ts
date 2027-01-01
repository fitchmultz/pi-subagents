import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after as afterAll, before as beforeAll, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  AgentSession,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import type { ReadonlyDeep as ReadonlyInput } from "type-fest";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { loadNativeAI } from "./native-host.ts";
import { registeredSession, waitFor } from "./native-readiness.ts";
import { assertDefined, record, records, text } from "./assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";

export const repo = fileURLToPath(new URL("../../", import.meta.url));

export function gate(t: TestContext): PromiseWithResolvers<void> {
  const deferred: PromiseWithResolvers<void> = Promise.withResolvers();
  t.after(() => deferred.resolve());
  return deferred;
}

export function failNativePreparation(event: BeforeAgentStartEvent, onThrow?: () => void): void {
  // Fail when Pi applies the options after handlers, outside the extension error catcher.
  Object.defineProperty(event.systemPromptOptions, "selectedTools", {
    get() {
      onThrow?.();
      throw new Error("Failed to prepare draft");
    },
  });
}

export function property(value: unknown, key: string): unknown {
  const result: unknown =
    typeof value === "object" && value !== null && key in value
      ? Reflect.get(value, key)
      : undefined;
  return result;
}

export function at(value: unknown, ...keys: readonly string[]): unknown {
  let current = value;
  for (const key of keys) {
    current = property(current, key);
  }
  return current;
}

interface PublishedToolResult {
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly details: unknown;
  readonly isError: boolean | undefined;
}

export function registeredTool(
  session: AgentSession,
  name: string,
): {
  readonly execute: (
    id: string,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    onUpdate?: (update: PublishedToolResult) => void,
  ) => Promise<PublishedToolResult>;
} {
  const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
  assertDefined(tool);
  return {
    async execute(id, params, signal, onUpdate) {
      return parse(
        await tool.execute(id, params, signal, onUpdate && ((update) => onUpdate(parse(update)))),
      );
    },
  };
  function parse(published: unknown): PublishedToolResult {
    const result = record(published);
    const isError = result["isError"];
    assert.ok(isError === undefined || typeof isError === "boolean");
    const content = records(result["content"]).map((part) => ({
      type: text(part["type"]),
      text: text(part["text"]),
    }));
    return { content, details: result["details"], isError };
  }
}

export function executeIntercom(
  target: { readonly session: AgentSession },
  params: Readonly<Record<string, unknown>>,
): Promise<PublishedToolResult> {
  return registeredTool(target.session, "intercom").execute(
    randomUUID(),
    params,
    new AbortController().signal,
  );
}

export function provenance(
  receiver: {
    readonly contextRequest: (
      channel: string,
      request: Readonly<Record<string, unknown>>,
    ) => Record<string, unknown>;
    readonly context: () => ExtensionContext;
  },
  messageId: string,
  rootSessionId = receiver.context().sessionManager.getSessionId(),
): Record<string, unknown> {
  return receiver.contextRequest("pi-intercom:provenance-query", {
    version: 1,
    rootSessionId,
    messageId,
  });
}

export function observedSession(
  sessions: readonly ReadonlyInput<SessionInfo>[],
  match: (session: ReadonlyInput<SessionInfo>) => boolean,
): ReadonlyInput<SessionInfo> {
  const session = sessions.find(match);
  assertDefined(session);
  return session;
}

export function inboundId(message: unknown): string | undefined {
  const id: unknown = property(property(property(message, "details"), "message"), "id");
  return typeof id === "string" ? id : undefined;
}

interface HeldRegistration {
  readonly socket: net.Socket;
  readonly args: Parameters<net.Socket["write"]>;
}

function isRegistrationFrame(frame: unknown, name: string): boolean {
  if (!Buffer.isBuffer(frame) || frame.length <= 4 || frame.readUInt32BE(0) !== frame.length - 4) {
    return false;
  }
  try {
    const message: unknown = JSON.parse(frame.toString("utf8", 4));
    return property(message, "type") === "register" && at(message, "session", "name") === name;
  } catch {
    return false;
  }
}

export function holdRegistration(
  t: TestContext,
  name: string,
): {
  readonly flushHeld: () => void;
  readonly waitForHeld: () => Promise<HeldRegistration>;
} {
  const original: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.equal(typeof original, "function");
  if (typeof original !== "function") {
    throw new Error("Socket write unavailable");
  }
  let held: HeldRegistration | undefined;
  let captured = false,
    flushed = false;
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      if (!captured && isRegistrationFrame(args[0], name)) {
        held = { socket: this, args };
        captured = true;
        return true;
      }
      const result: unknown = Reflect.apply(original, this, args);
      return result === true;
    },
  );
  const flushHeld = () => {
    if (held && !flushed) {
      flushed = true;
      Reflect.apply(original, held.socket, held.args);
    }
  };
  t.after(flushHeld);
  return {
    flushHeld,
    waitForHeld: async () => {
      await waitFor(
        () => held !== undefined,
        "real socket registration awaiting broker acknowledgement",
      );
      assertDefined(held);
      return held;
    },
  };
}

/** The failure of an intercom call that must fail. */
export async function failureOf(call: Promise<unknown>): Promise<{
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}> {
  const result = record(await call);
  assert.equal(result["isError"], true);
  return { message: text(at(result, "content", "0", "text")), details: record(result["details"]) };
}

/** Owns the native SDK sessions and private broker for one process-isolated replay suite. */
export async function createNativeIntercomReplay({
  detachedBroker = false,
}: { readonly detachedBroker?: boolean } = {}): Promise<NativeIntercomReplay> {
  // isolated-home.ts sets this before the suite loads the fixture.
  const runtimeDir = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  const evidenceDir = process.env["PI_INTERCOM_TEST_EVIDENCE_DIR"];
  if (evidenceDir !== undefined && evidenceDir !== "") {
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  }
  const root = realpathSync(mkdtempSync(path.join(evidenceDir ?? tmpdir(), "pi-intercom-native-")));
  const agentDir = path.join(root, "agent");
  for (const directory of [
    agentDir,
    path.join(root, "home"),
    path.join(root, "pi-subagents-runtime"),
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_SUBAGENT_")) {
      delete process.env[key];
    }
  }
  process.env["HOME"] = path.join(root, "home");
  process.env["USERPROFILE"] = process.env["HOME"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  process.env["PI_OFFLINE"] = "1";
  process.env["JITI_FS_CACHE"] = path.join(root, "jiti");

  // Pin the same package across the replay and fresh processes, including symlinked installs.
  const sdkRoot = realpathSync(packageRoot());
  const selectedPackage = process.env["PI_PACKAGE_DIR"];
  if (selectedPackage !== undefined && selectedPackage !== "") {
    assert.equal(sdkRoot, realpathSync(selectedPackage), "replay must use the selected SDK");
  }
  process.env["PI_PACKAGE_DIR"] = sdkRoot;
  const sdk = await loadSDK(sdkRoot);
  const nativeAI = await loadNativeAI(sdkRoot);

  function launchBroker(
    runtime = runtimeDir,
    collect: (chunk: unknown) => void = collectBrokerLog,
    profile = agentDir,
  ) {
    const child = spawn(process.execPath, [path.join(repo, "src/pi-intercom/broker/broker.ts")], {
      cwd: root,
      detached: detachedBroker,
      env: {
        PATH: process.env["PATH"],
        HOME: process.env["HOME"],
        USERPROFILE: process.env["USERPROFILE"],
        TMPDIR: tmpdir(),
        PI_CODING_AGENT_DIR: profile,
        PI_INTERCOM_RUNTIME_DIR: runtime,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    return child;
  }
  let brokerLog = "";
  const collectBrokerLog = (chunk: unknown) => {
    brokerLog += text(chunk);
  };
  let broker = launchBroker();

  const fixtureClient = new IntercomClient();
  beforeAll(async () => {
    await waitFor(() => brokerLog.includes("Intercom broker started"), "private broker");
    // Keep the suite's broker alive between cold SDK loads, beyond its 5s idle exit.
    await fixtureClient.connect({ name: "fixture-host", cwd: root, model: "fixture" });
  });
  afterAll(async () => {
    await fixtureClient.disconnect();
    if (broker.exitCode === null && broker.signalCode === null) {
      const exited = once(broker, "exit");
      broker.kill("SIGTERM");
      await exited;
    }
    if (evidenceDir !== undefined && evidenceDir !== "") {
      writeFileSync(path.join(root, "broker.log"), brokerLog);
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function restartBroker(description: string) {
    brokerLog = "";
    broker = launchBroker();
    await waitFor(() => brokerLog.includes("Intercom broker started"), description);
  }

  return {
    root,
    agentDir,
    sdkRoot,
    evidenceDir,
    fixtureClient,
    launchBroker,
    get broker() {
      return broker;
    },
    restartBroker,
    ...createReplaySessions({ root, agentDir, evidenceDir, sdk, nativeAI }),
    fauxAssistantMessage: nativeAI.fauxAssistantMessage,
    fauxToolCall: nativeAI.fauxToolCall,
    fauxProvider: nativeAI.fauxProvider,
    parseSessionEntries: sdk.parseSessionEntries,
  };
}

type NativeSDK = Awaited<ReturnType<typeof loadSDK>>;
type NativeAI = Awaited<ReturnType<typeof loadNativeAI>>;

export interface NativeIntercomReplay extends ReturnType<typeof createReplaySessions> {
  readonly root: string;
  readonly agentDir: string;
  readonly sdkRoot: string;
  readonly evidenceDir: string | undefined;
  readonly fixtureClient: IntercomClient;
  readonly broker: ChildProcess;
  readonly launchBroker: (
    runtime?: string,
    collect?: (chunk: unknown) => void,
    profile?: string,
  ) => ChildProcess;
  readonly restartBroker: (description: string) => Promise<void>;
  readonly fauxAssistantMessage: NativeAI["fauxAssistantMessage"];
  readonly fauxToolCall: NativeAI["fauxToolCall"];
  readonly fauxProvider: NativeAI["fauxProvider"];
  readonly parseSessionEntries: NativeSDK["parseSessionEntries"];
}

function createReplaySessions({
  root,
  agentDir,
  evidenceDir,
  sdk,
  nativeAI,
}: {
  readonly root: string;
  readonly agentDir: string;
  readonly evidenceDir: string | undefined;
  readonly sdk: NativeSDK;
  readonly nativeAI: NativeAI;
}) {
  const {
    createAgentSession,
    AgentSessionRuntime,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = sdk;
  const { fauxProvider, InMemoryCredentialStore } = nativeAI;
  async function makeSession(
    t: TestContext,
    name: string,
    options: {
      readonly cwd?: string;
      readonly configure?: (pi: ExtensionAPI) => void;
      readonly fixtureFirst?: boolean;
      readonly hasUI?: boolean;
      readonly confirm?: ExtensionContext["ui"]["confirm"];
      readonly lineage?: { readonly rootSessionId: string; readonly parentSessionId: string };
      readonly config?: Readonly<Record<string, unknown>>;
      readonly waitForRegistration?: boolean;
    } = {},
  ) {
    const cwd = options.cwd ?? path.join(root, name);
    if (options.cwd === undefined) {
      mkdirSync(cwd);
    }
    const faux = fauxProvider({ provider: `fixture-${name}` });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false, keepRecentTokens: 1 },
      retry: { enabled: false },
    });
    const events: Array<Record<string, unknown>> = [];
    const errors: Array<{ event: string; error: string }> = [];
    let ctx: ExtensionContext | undefined;
    let intercomEvents: ExtensionAPI["events"] | undefined;
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "Deterministic intercom regression fixture.",
      extensionsOverride: (base) =>
        options.fixtureFirst === true
          ? { ...base, extensions: base.extensions.toReversed() }
          : base,
      additionalExtensionPaths: [
        process.env["PI_INTERCOM_TEST_EXTENSION"] ?? path.join(repo, "src/pi-intercom/index.ts"),
      ],
      extensionFactories: [
        (pi: ExtensionAPI) => {
          intercomEvents = pi.events;
          pi.on("session_start", (event, context) => {
            ctx = context;
            pi.setSessionName(name);
            events.push({ type: "extension.session_start", reason: event.reason });
          });
          pi.on("message_end", (event) => {
            events.push({
              type: "extension.message_end",
              role: event.message.role,
              id: inboundId(event.message),
              stopReason: "stopReason" in event.message ? event.message.stopReason : undefined,
            });
          });
          pi.on("agent_settled", (_event, context) => {
            events.push({
              type: "extension.agent_settled",
              signalPresent: Boolean(context.signal),
              pending: context.hasPendingMessages(),
            });
          });
          pi.on("session_before_compact", ({ preparation }) => ({
            compaction: {
              summary: "Earlier fixture messages were handled.",
              firstKeptEntryId: preparation.firstKeptEntryId,
              tokensBefore: preparation.tokensBefore,
            },
          }));
          options.configure?.(pi);
        },
      ],
    });
    if (options.lineage) {
      process.env["PI_INTERCOM_ROOT_SESSION_ID"] = options.lineage.rootSessionId;
      process.env["PI_INTERCOM_PARENT_SESSION_ID"] = options.lineage.parentSessionId;
    }
    const configPath = path.join(agentDir, "intercom/config.json");
    if (options.config) {
      mkdirSync(path.dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(options.config));
    }
    try {
      await loader.reload();
    } finally {
      delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
      delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
    }
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      settingsManager,
      resourceLoader: loader,
      model: faux.getModel(),
      noTools: "builtin",
      sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
    });
    const runtime = new AgentSessionRuntime(
      session,
      { cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader, diagnostics: [] },
      async ({ sessionManager, sessionStartEvent }) => {
        await loader.reload();
        const next = await createAgentSession({
          cwd,
          agentDir,
          modelRuntime,
          settingsManager,
          resourceLoader: loader,
          model: faux.getModel(),
          noTools: "builtin",
          sessionManager,
          ...(sessionStartEvent !== undefined ? { sessionStartEvent } : {}),
        });
        return {
          ...next,
          services: {
            cwd,
            agentDir,
            modelRuntime,
            settingsManager,
            resourceLoader: loader,
            diagnostics: [],
          },
          diagnostics: [],
        };
      },
    );
    runtime.setRebindSession(async (next) => {
      await next.bindExtensions({
        mode: "print",
        onError: (error) => {
          errors.push(error);
        },
      });
    });
    let disposal: Promise<void> | undefined;
    const dispose = () => {
      disposal ??= runtime.dispose();
      return disposal;
    };
    session.subscribe((event) => {
      if (event.type === "message_end" || event.type === "agent_settled") {
        events.push({
          type: `sdk.${event.type}`,
          role: event.type === "message_end" ? event.message.role : undefined,
          id: event.type === "message_end" ? inboundId(event.message) : undefined,
        });
      }
    });
    const sender = new IntercomClient();
    const sends: string[] = [];
    t.after(async () => {
      if (!disposal) {
        await session.abort();
      }
      await dispose();
      await sender.disconnect();
      if (evidenceDir !== undefined && evidenceDir !== "") {
        writeFileSync(
          path.join(root, `${name}.json`),
          JSON.stringify(
            {
              sends,
              modelCalls: faux.state.callCount,
              errors,
              events,
              entries: session.sessionManager.getEntries(),
            },
            null,
            2,
          ),
        );
      }
    });
    await sender.connect({ name: `sender-${name}`, cwd, model: "fixture", ...options.lineage });
    try {
      await session.bindExtensions({
        mode: options.hasUI === true ? "rpc" : "print",
        ...(options.hasUI === true
          ? {
              uiContext: {
                ...session.extensionRunner.getUIContext(),
                ...(options.confirm ? { confirm: options.confirm } : {}),
              },
            }
          : {}),
        onError: (error) => {
          errors.push(error);
        },
      });
    } finally {
      if (options.config) {
        rmSync(configPath);
      }
    }
    if (options.waitForRegistration !== false) {
      await registeredSession(sender, session.sessionManager.getSessionId());
    }
    return {
      session,
      runtime,
      dispose,
      faux,
      events,
      errors,
      sender,
      sends,
      contextRequest: (channel: string, request: Readonly<Record<string, unknown>>) => {
        assertDefined(intercomEvents);
        let response: unknown;
        intercomEvents.emit(channel, {
          ...request,
          respond: (value: unknown) => {
            response = value;
          },
        });
        return record(response);
      },
      context: () => {
        assertDefined(ctx);
        return ctx;
      },
      visible: (id: string) =>
        session.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "custom_message")
          .filter((entry) => inboundId(entry) === id),
      settled: () => events.filter((event) => event["type"] === "sdk.agent_settled").length,
      send: async (
        id: string,
        input: ReadonlyInput<
          Omit<Parameters<InstanceType<typeof IntercomClient>["send"]>[1], "messageId">
        > = {
          text: `message:${id}`,
        },
      ) => {
        await registeredSession(sender, session.sessionManager.getSessionId());
        sends.push(id);
        const receipt = await sender.send(name, { ...input, messageId: id });
        assert.equal(receipt.accepted, true, JSON.stringify(receipt));
        return receipt;
      },
      status: async () => {
        const tool = registeredTool(session, "intercom");
        return JSON.stringify(
          await tool.execute("fixture-status", { action: "status" }, new AbortController().signal),
        );
      },
    };
  }

  async function makeJoiningSession(
    t: TestContext,
    name: string,
    options: Pick<NonNullable<Parameters<typeof makeSession>[2]>, "cwd" | "lineage">,
  ) {
    const { waitForHeld, flushHeld } = holdRegistration(t, name);
    const joining = await makeSession(t, name, {
      ...options,
      fixtureFirst: true,
      waitForRegistration: false,
      configure(pi) {
        pi.on("before_agent_start", () => {
          setImmediate(flushHeld);
        });
      },
    });
    // Finish Git discovery and socket setup without registering before the prompt.
    await waitForHeld();
    return joining;
  }

  return { makeSession, makeJoiningSession } as const;
}
