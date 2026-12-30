import { humanLabel } from "./peer-contract.ts";
import { normalizeLine, safeLabel, sendContentProblem } from "./state.ts";
import { reply, validatedClaim, type Engine, type Intercom } from "./tool-core.ts";
import type {
  DurableContext,
  ExternalTransport,
  Json,
  SubagentsDurableOptions,
  ToolExecutionApi,
  ToolExecutionResult,
} from "./types.ts";

const FAILED_GUIDANCE = "Delivery failed. Check the refusal reason and recipient before retrying.";
const UNCERTAIN_GUIDANCE =
  "Delivery uncertain: the message may have been sent. Do not retry automatically; check the recipient or delivery status first.";

export function externalTransport({
  hostAdapters,
  externalTransport: directTransport,
}: SubagentsDurableOptions): ExternalTransport | undefined {
  return hostAdapters?.()?.externalTransport ?? directTransport;
}

function isJsonRecord(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumberField(record: { [key: string]: Json }, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function externalLastReply(result: Json): ToolExecutionResult {
  if (!isJsonRecord(result)) {
    return reply(result, { action: "last" });
  }
  if (result["ok"] === false || typeof result["error"] === "string") {
    return { ...reply(result, { action: "last", status: "failed" }), isError: true };
  }
  const offset = finiteNumberField(result, "offset");
  const length = finiteNumberField(result, "length") ?? finiteNumberField(result, "totalLength");
  const nextOffset = finiteNumberField(result, "nextOffset");
  let truncated: boolean | undefined;
  if (typeof result["truncated"] === "boolean") {
    truncated = result["truncated"];
  } else if (nextOffset !== undefined) {
    truncated = true;
  } else if (offset !== undefined && length !== undefined) {
    const textLength = typeof result["text"] === "string" ? result["text"].length : undefined;
    truncated = textLength === undefined ? false : offset + textLength < length;
  }
  return reply(result, {
    action: "last",
    ...(offset === undefined ? {} : { offset }),
    ...(length === undefined ? {} : { length }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(truncated === undefined ? {} : { truncated }),
  });
}

function statusInput({ device, scope }: Intercom) {
  return {
    ...(device === undefined ? {} : { device }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function listInput(args: Intercom) {
  const { to, children } = args;
  return {
    ...statusInput(args),
    ...(to === undefined ? {} : { resolveTarget: String(to) }),
    ...(children === undefined ? {} : { children }),
  };
}

function lastInput({ device, to, entryId, offset, limit }: Intercom) {
  if (typeof to !== "string" || to.trim() === "") {
    throw new Error("External last requires a recipient");
  }
  if (typeof entryId === "number") {
    throw new Error("External last requires a string entryId");
  }
  return {
    to,
    ...(device === undefined ? {} : { device }),
    ...(entryId === undefined ? {} : { entryId }),
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function externalReply(args: Intercom, result: Json, claimValue?: string): ToolExecutionResult {
  const { action } = args;
  if (action === "last") {
    return externalLastReply(result);
  }
  if (isJsonRecord(result) && result["ok"] === false) {
    return { ...reply(result, { action, status: "failed" }), isError: true };
  }
  if (action === "claim") {
    const claim = claimValue ?? validatedClaim(args);
    return reply(result, {
      action,
      status: claim === "" ? "cleared" : "updated",
    });
  }
  return reply(result, { action });
}

function sendOptions({ device, exact, attachments }: Intercom, adapter: ExternalTransport) {
  if (adapter.sendMessage === undefined) {
    if (device !== undefined || exact === true || attachments !== undefined) {
      throw new Error("External device, exact, and attachment sends require sendMessage support");
    }
    return {};
  }
  return {
    ...(device === undefined ? {} : { device }),
    ...(exact === undefined ? {} : { exact }),
    ...(attachments === undefined ? {} : { attachments }),
  };
}

async function externalSend(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
  if (typeof args.to !== "string" || args.to.trim() === "") {
    throw new Error("External send requires a recipient name (to)");
  }
  if (!safeLabel(args.to)) {
    throw new Error(
      "External send recipient (to) must be single-line text without control characters",
    );
  }
  if (args.message === undefined || normalizeLine(args.message) === undefined) {
    throw new Error("External send requires a non-empty message");
  }
  const problem = sendContentProblem(args.message, args.attachments);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const receipt = await api.memo("external.receipt", context);
  const targetLabel = humanLabel(args.to);
  const details = {
    action: "send",
    ...(targetLabel === undefined ? {} : { targetLabel }),
  };
  const uncertain = (): ToolExecutionResult => ({
    ...reply(
      { status: "uncertain", operationId: api.taskId, guidance: UNCERTAIN_GUIDANCE },
      { ...details, status: "uncertain", guidance: UNCERTAIN_GUIDANCE },
    ),
    isError: true,
  });
  function received(value: Json): ToolExecutionResult {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (value["accepted"] === false || value["ok"] === false) {
        const failed: Json = { ...value, guidance: FAILED_GUIDANCE };
        return {
          ...reply(failed, { ...details, status: "failed", guidance: FAILED_GUIDANCE }),
          isError: true,
        };
      }
      if (value["accepted"] === true && value["delivered"] === false && value["queued"] === true) {
        return reply(value, { ...details, status: "queued" });
      }
    }
    return reply(value, { ...details, status: "sent" });
  }
  if (receipt !== undefined) {
    return received(receipt);
  }
  if ((await api.memo("external.intent", context)) !== undefined) {
    return uncertain();
  }
  const adapter = externalTransport(engine.options);
  if (adapter === undefined) {
    throw new Error("External transport is not available for this conversation");
  }
  const intent = {
    operationId: api.taskId,
    conversationId: api.conversationId,
    to: args.to,
    message: args.message,
    ...sendOptions(args, adapter),
  };
  await api.memo("external.intent", intent, context);
  let result: Json;
  try {
    result =
      adapter.sendMessage === undefined
        ? await adapter.send(intent, context)
        : await adapter.sendMessage(intent, context);
  } catch {
    return uncertain();
  }
  return received(await api.memo("external.receipt", result, context));
}

export async function externalIntercom(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
  const { action } = args;
  if (action === "send") {
    return externalSend(engine, args, api, context);
  }
  const adapter = externalTransport(engine.options);
  const source = { conversationId: api.conversationId };
  let result: Json | undefined;
  let claimValue: string | undefined;
  switch (action) {
    case "list":
      result = await adapter?.list?.({ ...listInput(args), ...source }, context);
      break;
    case "last":
      result = await adapter?.last?.({ ...lastInput(args), ...source }, context);
      break;
    case "status":
      result = await adapter?.status?.(context, { ...statusInput(args), ...source });
      break;
    case "claim":
      claimValue = validatedClaim(args);
      result = await adapter?.claim?.({ workingOn: claimValue, ...source }, context);
      break;
  }
  if (result === undefined) {
    throw new Error(`External ${action} requires a transport supporting ${action}`);
  }
  return externalReply(args, result, claimValue);
}
