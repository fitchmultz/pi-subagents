import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import type { SkepticModelRegistry } from "../../src/agent/overseer-request.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { digest, json, type Frozen } from "./cases.ts";
import { transform, type Arm, type Custom } from "./strategies.ts";

const modelSchema = obj({
  id: str(),
  provider: str(),
  api: str(),
  contextWindow: int({ minimum: 1 }),
  maxTokens: opt(int({ minimum: 1 })),
  reasoning: bool(),
  explicitCache: opt(bool()),
  oauth: opt(bool()),
});
const counts = { input: num(), output: num(), cacheRead: num(), cacheWrite: num() };
const assistant = compile(
  obj(
    {
      role: lit("assistant"),
      api: str(),
      provider: str(),
      model: str(),
      timestamp: num(),
      content: arr(
        union([
          obj({ type: lit("text"), text: str() }, { open: true }),
          obj({ type: lit("thinking"), thinking: str() }, { open: true }),
          obj(
            {
              type: lit("toolCall"),
              id: str(),
              name: str(),
              arguments: map(unknown()),
              argumentsError: opt(str()),
            },
            { open: true },
          ),
        ]),
      ),
      usage: obj(
        { ...counts, totalTokens: num(), cost: obj({ ...counts, total: num() }, { open: true }) },
        { open: true },
      ),
      stopReason: oneOf(["stop", "length", "toolUse", "error", "aborted", "deferred", "pending"]),
      errorMessage: opt(str()),
      diagnostics: opt(arr(obj({}, { open: true }))),
    },
    { open: true },
  ),
);
function isAssistant(value: unknown): value is AssistantMessage {
  return assistant.validate(value).ok;
}
const recordings = arr(
  obj(
    {
      caseId: str(),
      strategy: str(),
      judge: str(),
      repeat: int({ minimum: 1 }),
      calls: arr(
        obj(
          {
            model: modelSchema,
            response: opt(unknown()),
            thrown: opt(obj({ name: str(), message: str() })),
            requestHash: opt(str()),
          },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
);

type Snapshot = Static<typeof modelSchema>;
export interface Reviewer {
  readonly provider: string;
  readonly id: string;
  readonly api: string;
  readonly explicitCache: boolean;
}

export function reviewers(calls: readonly RecordedCall[]): Reviewer[] {
  return calls.map(({ model: { provider, id, api, explicitCache } }) => ({
    provider,
    id,
    api,
    explicitCache: explicitCache === true,
  }));
}

export interface RecordedCall {
  readonly model: Snapshot;
  readonly response?: AssistantMessage;
  readonly thrown?: { name: string; message: string };
  readonly requestHash?: string;
}
export interface Capture extends RecordedCall {
  readonly context: Context;
  readonly options: Pick<
    ModelsSimpleStreamOptions,
    "reasoning" | "maxRetries" | "sessionId" | "cacheRetention"
  >;
  readonly latencyMs: number;
}
export interface Tape {
  readonly caseId: string;
  readonly strategy: string;
  readonly judge: string;
  readonly repeat: number;
  readonly calls: readonly RecordedCall[];
}

export function readTapes(file: string): Tape[] {
  const value = json(file);
  assertValid(recordings, value);
  return value.map((tape) => ({
    caseId: tape.caseId,
    strategy: tape.strategy,
    judge: tape.judge,
    repeat: tape.repeat,
    calls: tape.calls.map((call) => {
      const { response, thrown } = call;
      const metadata = {
        model: call.model,
        ...(call.requestHash === undefined ? {} : { requestHash: call.requestHash }),
      };
      if (thrown && response === undefined) {
        return { ...metadata, thrown };
      }
      if (!isAssistant(response)) {
        throw new Error("Expected recorded AssistantMessage");
      }
      return { ...metadata, response };
    }),
  }));
}

function recordedModel(snapshot: Snapshot): Model<Api> {
  const { id, api, provider, contextWindow, reasoning } = snapshot;
  return {
    id,
    api,
    provider,
    contextWindow,
    reasoning,
    name: id,
    baseUrl: "",
    input: ["text"],
    maxTokens: snapshot.maxTokens ?? contextWindow,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(snapshot.explicitCache === true
      ? { compat: { supportsExplicitPromptCacheMode: true } }
      : {}),
  };
}

function captureModel(model: Model<Api>, registry: SkepticModelRegistry): Snapshot {
  const { id, provider, api, reasoning, contextWindow } = model;
  const explicitCache =
    (api === "openai-responses" || api === "azure-openai-responses") &&
    model.compat !== undefined &&
    "supportsExplicitPromptCacheMode" in model.compat &&
    model.compat.supportsExplicitPromptCacheMode === true;
  return {
    id,
    provider,
    api,
    contextWindow,
    maxTokens: model.maxTokens,
    reasoning,
    explicitCache,
    oauth: registry.isUsingOAuth?.(model) === true,
  };
}

function requestHash(context: Context, options: Capture["options"]) {
  const messages = context.messages.map(({ timestamp: _time, ...message }) => message);
  return digest(JSON.stringify({ ...context, messages, reasoning: options.reasoning }));
}

export function offline(calls: readonly RecordedCall[]): {
  registry: SkepticModelRegistry;
  verify: () => void;
} {
  const models = Array.from(
    new Map(
      calls.map(({ model }) => [model.provider + "/" + model.id, recordedModel(model)]),
    ).values(),
  );
  let index = 0;
  let mismatch = false;
  const registry: SkepticModelRegistry = {
    getAvailable: () => models,
    find: (provider, id) => models.find((model) => model.id === id && model.provider === provider),
    isUsingOAuth: (model) =>
      calls.some(
        (call) =>
          call.model.id === model.id &&
          call.model.provider === model.provider &&
          call.model.oauth === true,
      ),
    streamSimple: (model, context, options) => ({
      result: async () => {
        const call = calls[index++];
        if (
          !call ||
          call.model.id !== model.id ||
          call.model.provider !== model.provider ||
          (call.requestHash !== undefined &&
            call.requestHash !== requestHash(context, options ?? {}))
        ) {
          mismatch = true;
          throw new TypeError("Recorded reviewer request mismatch");
        }
        return recordedResult(call);
      },
    }),
  };
  const verify = () => {
    if (mismatch || index !== calls.length) {
      throw new Error("Recorded requests do not match this replay");
    }
  };
  return { registry, verify };
}

function recordedResult(call: RecordedCall) {
  if (call.response) {
    return call.response;
  }
  if (!call.thrown) {
    throw new TypeError("Missing response");
  }
  const { name, message } = call.thrown;
  const constructor =
    [RangeError, TypeError, ReferenceError].find((type) => type.name === name) ?? Error;
  throw new constructor(message);
}

export function record(
  registry: SkepticModelRegistry,
  item: Frozen,
  selected: Arm,
  custom?: Custom,
): {
  registry: SkepticModelRegistry;
  calls: Capture[];
} {
  const calls: Capture[] = [];
  const wrapped: SkepticModelRegistry = {
    getAvailable: () => registry.getAvailable(),
    find: (provider, id) => registry.find(provider, id),
    isUsingOAuth: (model) => registry.isUsingOAuth?.(model) === true,
    streamSimple: (model, input, options = {}) => {
      const context = transform(input, item, selected, custom);
      const { reasoning, maxRetries, sessionId, cacheRetention } = options;
      const safeOptions = {
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(cacheRetention === undefined ? {} : { cacheRetention }),
      };
      const meta = captureModel(model, registry);
      const fingerprint = requestHash(context, safeOptions);
      const start = performance.now();
      const details = { model: meta, context, options: safeOptions, requestHash: fingerprint };
      return {
        result: async () => {
          try {
            const response = await registry.streamSimple(model, context, options).result();
            calls.push({ ...details, response, latencyMs: performance.now() - start });
            return response;
          } catch (error) {
            const thrown =
              error instanceof Error
                ? { name: error.name, message: error.message }
                : { name: "Error", message: String(error) };
            calls.push({ ...details, thrown, latencyMs: performance.now() - start });
            throw error;
          }
        },
      };
    },
  };
  return { registry: wrapped, calls };
}
