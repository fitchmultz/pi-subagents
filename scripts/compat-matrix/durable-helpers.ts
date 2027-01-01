import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertConstructor,
  assertFunction,
  assertRecord,
  assertSame,
  callAsyncMethod,
  callMethod,
  type CellId,
  type DynamicFn,
  getProp,
  importDynamicModule,
  isCallable,
} from "./common.ts";
import { resolveDurableEntryFromTarget, resolvePackageDir, verifyPackageGraph } from "./hosts.ts";

export interface DurableHost {
  readonly durable: Record<string, unknown>;
  readonly sqliteNode: Record<string, unknown>;
  readonly envNode: Record<string, unknown>;
  readonly toolsMod: Record<string, unknown>;
  readonly codemodeMod: Record<string, unknown>;
  readonly piCodemode: Record<string, unknown>;
  readonly piAi: Record<string, unknown>;
  readonly backgroundContext: unknown;
  readonly createSubagentsDurableExtension: DynamicFn;
}

export interface FauxHelpers {
  readonly createModels: DynamicFn;
  readonly fauxProvider: DynamicFn;
  readonly fauxAssistantMessage: DynamicFn;
  readonly fauxText: DynamicFn;
  readonly fauxToolCall: DynamicFn;
}

export interface OpenedDurable {
  readonly storage: unknown;
  readonly harness: unknown;
  readonly root: unknown;
  readonly models: unknown;
  readonly faux: unknown;
  readonly registry: unknown;
  readonly reports: unknown[];
  readonly close: () => Promise<void>;
}

export function getFauxHelpers(host: DurableHost): FauxHelpers {
  return {
    createModels: assertFunction(host.piAi["createModels"], "pi-ai.createModels"),
    fauxProvider: assertFunction(host.piAi["fauxProvider"], "pi-ai.fauxProvider"),
    fauxAssistantMessage: assertFunction(
      host.piAi["fauxAssistantMessage"],
      "pi-ai.fauxAssistantMessage",
    ),
    fauxText: assertFunction(host.piAi["fauxText"], "pi-ai.fauxText"),
    fauxToolCall: assertFunction(host.piAi["fauxToolCall"], "pi-ai.fauxToolCall"),
  };
}

export function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  const content = message["content"];
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .join("\n");
}

function userMessages(requestContext: Record<string, unknown>): readonly Record<string, unknown>[] {
  const msgs = assertArray(requestContext["messages"], "requestContext.messages");
  const users: Record<string, unknown>[] = [];
  for (const msg of msgs) {
    if (isRecord(msg) && msg["role"] === "user") {
      users.push(msg);
    }
  }
  return users;
}

export function allUserText(requestContext: Record<string, unknown>): string {
  return userMessages(requestContext).map(messageText).join("\n---\n");
}

export function latestUserText(requestContext: Record<string, unknown>): string {
  const users = userMessages(requestContext);
  const last = users.at(-1);
  return last === undefined ? "" : messageText(last);
}

export function actorInputText(
  host: DurableHost,
  text: string,
  kind: "parent" | "agent" | "extension",
  name?: string | number,
): string {
  // Faux responds to the provider projection, while the journal keeps the unframed body.
  const sender = name === undefined ? kind : `${kind}:${name}`;
  return isCallable(host.piAi["projectUserMessage"]) ? `[${sender}] ${text} [/${kind}]` : text;
}

export function assertStoredActorInput(
  host: DurableHost,
  message: unknown,
  text: string,
  kind: "parent" | "agent",
  name: string | number,
): void {
  assertSame(messageText(message), text);
  if (isCallable(host.piAi["projectUserMessage"])) {
    assert.deepEqual(getProp(message, "origin"), { kind, name: String(name) });
  }
}

export function storedUserMessage(entry: unknown): Record<string, unknown> | undefined {
  if (!isRecord(entry) || entry["kind"] !== "pi.user" || !isUnknownArray(entry["model"])) {
    return undefined;
  }
  return entry["model"].find(
    (message): message is Record<string, unknown> =>
      isRecord(message) && message["role"] === "user",
  );
}

export function lastNonSystemMessage(
  requestContext: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const msgs = assertArray(requestContext["messages"], "requestContext.messages");
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg["role"] !== "system") {
      return msg;
    }
  }
  return undefined;
}

export function makeToolCallMessage(
  helpers: FauxHelpers,
  calls: readonly (readonly [string, Record<string, unknown>, string?])[],
): unknown {
  const blocks = calls.map(([name, args, id]) =>
    id === undefined ? helpers.fauxToolCall(name, args) : helpers.fauxToolCall(name, args, { id }),
  );
  return helpers.fauxAssistantMessage(blocks, { stopReason: "toolUse" });
}

export function makeTextMessage(helpers: FauxHelpers, text: string): unknown {
  return helpers.fauxAssistantMessage([helpers.fauxText(text)]);
}

export function createRoutedResponder(
  handler: (
    requestContext: Record<string, unknown>,
    callOptions: unknown,
    count: number,
  ) => unknown,
  steps = 60,
): readonly unknown[] {
  let count = 0;
  const step = (requestContext: unknown, callOptions: unknown): unknown => {
    count += 1;
    return handler(assertRecord(requestContext, "faux requestContext"), callOptions, count);
  };
  return Array.from({ length: steps }, () => step);
}

export function flattenStorageWrites(batches: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(batches)) {
    return [];
  }
  const writes: Record<string, unknown>[] = [];
  for (const batch of batches) {
    if (!Array.isArray(batch)) {
      continue;
    }
    for (const write of batch) {
      if (isRecord(write)) {
        writes.push(write);
      }
    }
  }
  return writes;
}

export function hasChildConversationCreate(
  batches: unknown,
  parentConversationId: number,
): boolean {
  return flattenStorageWrites(batches).some(
    (write) =>
      write["type"] === "conversation" &&
      isRecord(write["value"]) &&
      typeof write["value"]["id"] === "number" &&
      write["value"]["id"] !== parentConversationId,
  );
}

export function findTerminalToolTaskId(batches: unknown): number | undefined {
  for (const write of flattenStorageWrites(batches)) {
    if (
      write["type"] === "task" &&
      isRecord(write["value"]) &&
      write["value"]["kind"] === "pi.tool" &&
      isRecord(write["value"]["state"]) &&
      write["value"]["state"]["status"] === "terminal" &&
      typeof write["value"]["id"] === "number"
    ) {
      return write["value"]["id"];
    }
  }
  return undefined;
}

export function hasChildAssistantAnswerWrite(
  batches: unknown,
  needle: string,
  parentConversationId: number,
): boolean {
  return flattenStorageWrites(batches).some(
    (write) =>
      write["type"] === "entry" &&
      isRecord(write["value"]) &&
      write["value"]["conversationId"] !== parentConversationId &&
      write["value"]["kind"] === "pi.assistant" &&
      JSON.stringify(write["value"]["model"]).includes(needle),
  );
}

export function hasParentSubmissionWrite(batches: unknown, parentConversationId: number): boolean {
  return flattenStorageWrites(batches).some(
    (write) =>
      write["type"] === "submission" &&
      isRecord(write["value"]) &&
      write["value"]["conversationId"] === parentConversationId,
  );
}

function wrapStorageWithCommitObserver(
  storage: unknown,
  hooks: {
    readonly beforeCommit?: ((batches: unknown) => Promise<void> | void) | undefined;
    readonly onCommit?: ((batches: unknown) => Promise<void> | void) | undefined;
  },
): unknown {
  const target = assertRecord(storage, "storage");
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === "commit") {
        const orig = assertFunction(Reflect.get(obj, "commit", obj), "storage.commit");
        return async (batches: unknown, receive: unknown, ctx: unknown): Promise<unknown> => {
          if (hooks.beforeCommit !== undefined) {
            await hooks.beforeCommit(batches);
          }
          const result: unknown = await Promise.resolve(
            Reflect.apply(orig, obj, [batches, receive, ctx]),
          );
          if (hooks.onCommit !== undefined) {
            await hooks.onCommit(batches);
          }
          return result;
        };
      }
      const value: unknown = Reflect.get(obj, prop, receiver);
      if (isCallable(value)) {
        return (...args: readonly unknown[]): unknown => Reflect.apply(value, obj, args);
      }
      return value;
    },
  });
}

function wrapExtensionTaskPhases(
  extension: unknown,
  taskName: string,
  beforePhase: (task: Record<string, unknown>, runtime: Record<string, unknown>) => Promise<void>,
): unknown {
  if (!isRecord(extension) || !Array.isArray(extension["tasks"])) {
    return extension;
  }
  const wrappedTasks = extension["tasks"].map((taskEntry: unknown) => {
    if (!isRecord(taskEntry) || !isRecord(taskEntry["definition"])) {
      return taskEntry;
    }
    const definition = taskEntry["definition"];
    if (definition["name"] !== taskName || !isRecord(definition["phases"])) {
      return taskEntry;
    }
    const phases = definition["phases"];
    const wrappedPhases: Record<string, unknown> = {};
    for (const [phaseName, handler] of Object.entries(phases)) {
      if (!isCallable(handler)) {
        wrappedPhases[phaseName] = handler;
        continue;
      }
      wrappedPhases[phaseName] = async (
        runningTask: unknown,
        runtime: unknown,
        context: unknown,
      ): Promise<unknown> => {
        const taskRec = assertRecord(runningTask, `${taskName}.${phaseName} task`);
        const runtimeRec = assertRecord(runtime, `${taskName}.${phaseName} runtime`);
        await beforePhase(taskRec, runtimeRec);
        if (runtimeRec["signal"] instanceof AbortSignal && runtimeRec["signal"].aborted) {
          return undefined;
        }
        return Reflect.apply(handler, phases, [runningTask, runtime, context]);
      };
    }
    return {
      ...taskEntry,
      definition: {
        ...definition,
        phases: wrappedPhases,
      },
    };
  });
  return { ...extension, tasks: wrappedTasks };
}

export async function openDurableHarness(
  host: DurableHost,
  options: {
    readonly sqliteFile?: string | undefined;
    readonly extensionOptions?: Record<string, unknown> | undefined;
    readonly beforeReporterPhase?:
      | ((task: Record<string, unknown>, runtime: Record<string, unknown>) => Promise<void>)
      | undefined;
    readonly withCodingTools?: boolean | undefined;
    readonly extensions?: readonly unknown[];
    readonly steeringMode?: "all";
    readonly workspaceDir?: string | undefined;
    readonly responses: readonly unknown[];
    readonly beforeCommit?: ((batches: unknown) => Promise<void> | void) | undefined;
    readonly onCommit?: ((batches: unknown) => Promise<void> | void) | undefined;
  },
): Promise<OpenedDurable> {
  const helpers = getFauxHelpers(host);
  const faux = helpers.fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  callMethod(faux, "setResponses", options.responses);
  const models = helpers.createModels();
  callMethod(models, "setProvider", getProp(faux, "provider"));

  const createRegistry = assertFunction(host.durable["createRegistry"], "durable.createRegistry");
  const registry = createRegistry();

  let sandbox: unknown;
  let rawStorage: unknown;
  let harness: unknown;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      if (harness !== undefined) {
        await callAsyncMethod(harness, "close", host.backgroundContext);
      }
    } finally {
      try {
        if (typeof getProp(sandbox, "close") === "function") {
          await callAsyncMethod(sandbox, "close");
        }
      } finally {
        if (typeof getProp(rawStorage, "close") === "function") {
          await callAsyncMethod(rawStorage, "close", host.backgroundContext);
        }
      }
    }
  };

  try {
    if (options.withCodingTools === true) {
      const createCodingTools = assertFunction(
        host.toolsMod["createCodingTools"],
        "tools.createCodingTools",
      );
      const createCodemodeExtension = assertFunction(
        host.codemodeMod["createCodemodeExtension"],
        "codemode.createCodemodeExtension",
      );
      const CodemodeSandboxCtor = assertConstructor(
        host.piCodemode["CodemodeSandbox"],
        "pi-codemode.CodemodeSandbox",
      );
      sandbox = new CodemodeSandboxCtor();
      callMethod(registry, "install", createCodingTools());
      callMethod(registry, "install", createCodemodeExtension({ sandbox, models: false }));
    }

    const rawSubagentsExt = host.createSubagentsDurableExtension(host.durable, {
      harness: () => (closed ? undefined : harness),
      ...options.extensionOptions,
    });
    const subagentsExt =
      options.beforeReporterPhase === undefined
        ? rawSubagentsExt
        : wrapExtensionTaskPhases(
            rawSubagentsExt,
            "fitchmultz.subagents.reporter",
            options.beforeReporterPhase,
          );
    callMethod(registry, "install", subagentsExt);
    for (const extension of options.extensions ?? []) {
      callMethod(registry, "install", extension);
    }

    if (options.sqliteFile !== undefined) {
      const openSqlite = assertFunction(
        host.sqliteNode["openNodeSqliteStorage"],
        "sqlite/node.openNodeSqliteStorage",
      );
      rawStorage = await Promise.resolve(openSqlite(options.sqliteFile));
    } else {
      const MemoryStorageCtor = assertConstructor(
        host.durable["MemoryStorage"],
        "durable.MemoryStorage",
      );
      rawStorage = new MemoryStorageCtor();
    }
    const storage =
      options.beforeCommit === undefined && options.onCommit === undefined
        ? rawStorage
        : wrapStorageWithCommitObserver(rawStorage, {
            beforeCommit: options.beforeCommit,
            onCommit: options.onCommit,
          });

    const reports: unknown[] = [];
    const envFactory =
      options.workspaceDir === undefined
        ? undefined
        : (target: unknown) => {
            const NodeEnvCtor = assertConstructor(
              host.envNode["NodeExecutionEnv"],
              "env/node.NodeExecutionEnv",
            );
            const cwdValue =
              isRecord(target) && typeof target["cwd"] === "string"
                ? target["cwd"]
                : options.workspaceDir;
            return new NodeEnvCtor({ cwd: cwdValue });
          };

    const harnessObj = assertRecord(host.durable["Harness"], "durable.Harness");
    const openFn = assertFunction(harnessObj["open"], "durable.Harness.open");
    harness = await Promise.resolve(
      openFn(
        storage,
        {
          models,
          registry,
          ...(options.steeringMode === undefined
            ? {}
            : { settings: { steeringMode: options.steeringMode } }),
          ...(envFactory === undefined ? {} : { env: envFactory }),
          onReport: (report: unknown) => {
            reports.push(report);
          },
        },
        host.backgroundContext,
      ),
    );
    const root = await callAsyncMethod(harness, "root", host.backgroundContext, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });

    return { storage, harness, root, models, faux, registry, reports, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Durable harness startup and cleanup failed",
        {
          cause: cleanupError,
        },
      );
    }
    throw error;
  }
}

export async function waitForHarnessQuiet(
  host: Pick<DurableHost, "backgroundContext">,
  harness: unknown,
  description = "harness background & foreground tasks quiet",
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const timeoutMessage = `Timed out after ${timeoutMs}ms waiting for: ${description}`;
  const remaining = () => {
    const left = deadline - Date.now();
    assert.ok(left > 0, timeoutMessage);
    return left;
  };
  const waitForIdle = async (): Promise<void> => {
    const left = remaining();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      await Promise.race([
        callAsyncMethod(harness, "waitForIdle", host.backgroundContext),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(timeoutMessage)), left);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  await waitForIdle();
  while (true) {
    const wake = assertRecord(callMethod(harness, "wake"), "harness.wake()");
    if (wake["active"] === false) {
      break;
    }
    await delay(Math.min(25, remaining()));
  }
  await waitForIdle();
}

export async function submitAndWait(
  host: DurableHost,
  conversation: unknown,
  content: string,
): Promise<Record<string, unknown>> {
  const submission = await callAsyncMethod(
    conversation,
    "submit",
    { type: "input", content },
    host.backgroundContext,
  );
  const settled = await callAsyncMethod(submission, "wait", host.backgroundContext);
  return assertRecord(settled, "settled submission");
}

export async function allConversationEntries(
  host: Pick<DurableHost, "backgroundContext">,
  conversation: unknown,
): Promise<readonly Record<string, unknown>[]> {
  const page = assertRecord(
    await callAsyncMethod(conversation, "entries", {}, 500, undefined, host.backgroundContext),
    "conversation.entries page",
  );
  const items = assertArray(page["items"], "entries.items");
  return [...items].reverse().map((item, idx) => assertRecord(item, `entries.items[${idx}]`));
}

export function findToolResults(
  entries: readonly Record<string, unknown>[],
  toolName: string,
): readonly Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (entry["kind"] !== "pi.tool-result" || !Array.isArray(entry["model"])) {
      continue;
    }
    const msg: unknown = entry["model"][0];
    if (isRecord(msg) && msg["toolName"] === toolName) {
      found.push(msg);
    }
  }
  return found;
}

export function parseToolResultMessageJson(
  msg: Record<string, unknown>,
  label: string,
): Record<string, unknown> {
  const text = messageText(msg);
  const parsed: unknown = JSON.parse(text);
  return assertRecord(parsed, label);
}

export async function loadDurableHost(
  cell: CellId,
  durableRoot: string,
  expectedAncestor: string,
  targetRoot: string,
): Promise<{ readonly host: DurableHost; readonly graph: Record<string, string> }> {
  const anchor = join(durableRoot, "package.json");
  const graph = verifyPackageGraph(
    anchor,
    expectedAncestor,
    [
      "@earendil-works/pi-durable",
      "@earendil-works/chord",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-schema",
    ],
    "1.12.0",
    cell === 4 ? expectedAncestor : undefined,
  );
  const durableEntry = resolveDurableEntryFromTarget(targetRoot);
  graph["@fitchmultz/pi-subagents/durable"] = durableEntry;

  const piAiDir = resolvePackageDir("@earendil-works/pi-ai", anchor);
  const chordDir = resolvePackageDir("@earendil-works/chord", anchor);
  const piCodemodeDir = resolvePackageDir("@earendil-works/pi-codemode", anchor);

  const [
    durable,
    sqliteNode,
    envNode,
    toolsMod,
    codemodeMod,
    piCodemode,
    piAi,
    chordCtx,
    targetMod,
  ] = await Promise.all([
    importDynamicModule(join(durableRoot, "dist/index.js")),
    importDynamicModule(join(durableRoot, "dist/storage/sqlite/node.js")),
    importDynamicModule(join(durableRoot, "dist/env/node.js")),
    importDynamicModule(join(durableRoot, "dist/tools/index.js")),
    importDynamicModule(join(durableRoot, "dist/codemode/index.js")),
    importDynamicModule(join(piCodemodeDir, "dist/index.js")),
    importDynamicModule(join(piAiDir, "dist/index.js")),
    importDynamicModule(join(chordDir, "dist/context/index.js")),
    importDynamicModule(durableEntry),
  ]);

  const createSubagentsDurableExtension = assertFunction(
    targetMod["createSubagentsDurableExtension"],
    `${durableEntry}#createSubagentsDurableExtension`,
  );

  assert.ok(
    chordCtx["BACKGROUND_CONTEXT"] !== undefined,
    "chord/context must export BACKGROUND_CONTEXT",
  );

  return {
    graph,
    host: {
      durable,
      sqliteNode,
      envNode,
      toolsMod,
      codemodeMod,
      piCodemode,
      piAi,
      backgroundContext: chordCtx["BACKGROUND_CONTEXT"],
      createSubagentsDurableExtension,
    },
  };
}
