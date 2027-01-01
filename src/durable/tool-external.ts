import { hasVisibleText } from "../shared/intercom-text.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";
import {
  appendNestedSend,
  nestedSendBoundary,
  nestedSendReference,
  type AcceptedRequest,
} from "./intercom-sent.ts";
import { humanLabel } from "./peer-contract.ts";
import { isJsonRecord, normalizeLine, safeLabel, sendContentProblem } from "./state.ts";
import { reply, validatedClaim, type Engine, type Intercom } from "./tool-core.ts";
import type {
  DurableContext,
  ExternalLastBatchRow,
  ExternalTransport,
  Json,
  SubagentsDurableOptions,
  ToolExecutionApi,
  ToolExecutionResult,
} from "./types.ts";

const FAILED_GUIDANCE = "Delivery failed. Check the refusal reason and recipient before retrying.";
const UNCERTAIN_GUIDANCE =
  "Delivery uncertain: the message may have been sent. Do not retry automatically; check the recipient or delivery status first.";
const SKIPPED_AFTER_FIRST_REPLY = "Skipped after first reply.";

export function externalTransport({
  hostAdapters,
  externalTransport: directTransport,
}: SubagentsDurableOptions): ExternalTransport | undefined {
  return hostAdapters?.()?.externalTransport ?? directTransport;
}

function finiteNumberField(record: { [key: string]: Json }, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function lastFailed(result: Record<string, Json>) {
  return result["ok"] === false || typeof result["error"] === "string";
}

function lastPage(result: Record<string, Json>) {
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
  return {
    ...(offset === undefined ? {} : { offset }),
    ...(length === undefined ? {} : { length }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

function externalLastReply(result: Json): ToolExecutionResult {
  if (!isJsonRecord(result)) {
    return reply(result, { action: "last" });
  }
  if (lastFailed(result)) {
    return { ...reply(result, { action: "last", status: "failed" }), isError: true };
  }
  return reply(result, { action: "last", ...lastPage(result) });
}

function statusInput({ device, scope }: Intercom) {
  return {
    ...(device === undefined ? {} : { device }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function listInput(args: Intercom) {
  const { to, children, firstMatch } = args;
  return {
    ...statusInput(args),
    ...(to === undefined ? {} : { resolveTarget: String(to) }),
    ...(children === undefined ? {} : { children }),
    ...(firstMatch === undefined ? {} : { firstMatch }),
  };
}

function lastOptions({ device, exact, offset, limit }: Intercom) {
  return {
    ...(device === undefined ? {} : { device }),
    ...(exact === undefined ? {} : { exact }),
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function lastInput(args: Intercom) {
  const { to, entryId } = args;
  if (typeof to !== "string" || to.trim() === "") {
    throw new Error("External last requires a recipient");
  }
  if (typeof entryId === "number") {
    throw new Error("External last requires a string entryId");
  }
  return {
    to,
    ...lastOptions(args),
    ...(entryId === undefined ? {} : { entryId }),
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

function sendOptions({ device, exact, attachments }: Intercom) {
  return {
    ...(device === undefined ? {} : { device }),
    ...(exact === undefined ? {} : { exact }),
    ...(attachments === undefined ? {} : { attachments }),
  };
}

function sendStatus(value: Json | undefined) {
  if (value === undefined || value === null) {
    return "uncertain";
  }
  if (isJsonRecord(value)) {
    if (value["deliveryUnknown"] === true || value["status"] === "uncertain") {
      return "uncertain";
    }
    if (
      value["accepted"] === false ||
      value["ok"] === false ||
      value["status"] === "failed" ||
      typeof value["error"] === "string"
    ) {
      return "failed";
    }
    if (value["accepted"] === true && value["delivered"] === false && value["queued"] === true) {
      return "queued";
    }
  }
  // Legacy adapters can acknowledge a send without structured status flags.
  return "sent";
}

async function journaledSend(
  api: ToolExecutionApi,
  context: DurableContext,
  prepare: () => { intent: Record<string, Json>; dispatch: () => Promise<Json> },
  nested: boolean,
) {
  const receipt = await api.memo("external.receipt", context);
  if (receipt !== undefined && !nested) {
    return { receipt };
  }
  const saved = await api.memo("external.intent", context);
  if (saved !== undefined || receipt !== undefined) {
    const after =
      saved !== undefined && isJsonRecord(saved) ? finiteNumberField(saved, "after") : undefined;
    return { receipt, after, replayed: true };
  }
  const { intent, dispatch } = prepare();
  const after = nested
    ? await api.commit((tx) => nestedSendBoundary(tx, api.conversationId), context)
    : undefined;
  await api.memo("external.intent", after === undefined ? intent : { ...intent, after }, context);
  context.abortSignal?.throwIfAborted();
  let result: Json;
  try {
    result = await dispatch();
  } catch {
    context.abortSignal?.throwIfAborted();
    return { receipt: undefined };
  }
  return { receipt: await api.memo("external.receipt", result, context), after };
}

function validateTarget(to: string) {
  if (!safeLabel(to)) {
    throw new Error("External recipient (to) must be single-line text without control characters");
  }
  if (to.trim() === "") {
    throw new Error("External recipient (to) must not be blank");
  }
}

function batchTargets(to: string[]): string[] {
  if (to.length === 0) {
    throw new Error("External batch requires at least one recipient");
  }
  to.forEach(validateTarget);
  return [...new Set(to)];
}

function batchSendStatus(row: Record<string, Json>) {
  if (row["deliveryUnknown"] === true) {
    return "uncertain";
  }
  const refused = row["ok"] === false || typeof row["error"] === "string";
  const accepted = row["accepted"];
  const delivered = row["delivered"];
  const queued = row["queued"] === true;
  if (accepted === true) {
    if (refused || (delivered === true && queued)) {
      return "uncertain";
    }
    if (queued) {
      return "queued";
    }
    return delivered === false ? "uncertain" : "sent";
  }
  if (delivered === true || queued) {
    return "uncertain";
  }
  return accepted === false || refused ? "failed" : "uncertain";
}

function batchSendRow(
  to: string,
  row: Record<string, Json> | null | undefined,
): Record<string, Json> {
  if (row !== null && row !== undefined) {
    const status = batchSendStatus(row);
    if (status === "failed") {
      return { ...row, accepted: false };
    }
    if (status !== "uncertain") {
      return row;
    }
  }
  const conflict = row === null ? { reason: "The transport returned conflicting receipts." } : {};
  return {
    ...row,
    ...conflict,
    to,
    accepted: false,
    delivered: false,
    ...(row?.["queued"] === true ? { queued: false } : {}),
    deliveryUnknown: true,
    guidance: UNCERTAIN_GUIDANCE,
  };
}

function isSkippedLastRow(row: Record<string, Json>): boolean {
  return row["ok"] === false && row["skipped"] === true;
}

function batchLastStatus(row: Record<string, Json>) {
  if (isSkippedLastRow(row)) {
    return "skipped";
  }
  return lastFailed(row) ? "failed" : "read";
}

function batchLastRow(
  to: string,
  row: Record<string, Json> | null | undefined,
): Record<string, Json> {
  if (row !== null && row !== undefined) {
    if (isSkippedLastRow(row)) {
      const error = row["error"];
      return {
        ...row,
        to,
        ok: false,
        skipped: true,
        error: typeof error === "string" && error !== "" ? error : SKIPPED_AFTER_FIRST_REPLY,
      };
    }
    if (row["ok"] === true && row["skipped"] !== true && !lastFailed(row)) {
      return row;
    }
  }
  const fallback =
    row === null
      ? "The transport returned conflicting reply receipts."
      : "The transport returned no confirmed reply.";
  const error = row?.["error"];
  const rest = row === null || row === undefined ? {} : { ...row };
  delete rest["skipped"];
  return { ...rest, to, ok: false, error: typeof error === "string" ? error : fallback };
}

function batchRows(
  equal: Engine["equal"],
  action: "send" | "last",
  to: string[],
  value: Json | undefined,
) {
  const rows = value !== undefined && isJsonRecord(value) ? value["results"] : undefined;
  const found = new Map<string, Record<string, Json> | null>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (isJsonRecord(row) && typeof row["to"] === "string") {
        const target = row["to"];
        const first = found.get(target);
        if (first === undefined) {
          found.set(target, row);
        } else if (first !== null && !equal(first, row)) {
          found.set(target, null);
        }
      }
    }
  }
  const normalize = action === "send" ? batchSendRow : batchLastRow;
  return to.map((target) => normalize(target, found.get(target)));
}

function batchOverallStatus(
  action: "send" | "last",
  states: ReadonlySet<string>,
  good: boolean,
): string {
  if (action === "last") {
    if (!good) {
      return "failed";
    }
    return states.has("failed") ? "partial" : "read";
  }
  if (states.has("uncertain")) {
    return good ? "partial" : "uncertain";
  }
  if (states.has("failed")) {
    return good ? "partial" : "failed";
  }
  return states.has("sent") ? "sent" : "queued";
}

function batchReply(action: "send" | "last", results: Record<string, Json>[]) {
  const detailed =
    action === "send"
      ? results.map((row) => ({ ...row, status: batchSendStatus(row) }))
      : results.map((row) => ({
          ...row,
          ...lastPage(row),
          status: batchLastStatus(row),
        }));
  const states = new Set(detailed.map((row) => row.status));
  const good = states.has("sent") || states.has("queued") || states.has("read");
  const status = batchOverallStatus(action, states, good);
  const skipped = detailed.filter((row) => row.status === "skipped").length;
  return {
    ...reply(
      { results },
      {
        action,
        status,
        count: results.length,
        ...(skipped === 0 ? {} : { skipped }),
        results: detailed,
        ...(states.has("uncertain") ? { guidance: UNCERTAIN_GUIDANCE } : {}),
      },
    ),
    ...(good ? {} : { isError: true }),
  };
}

function prepareSend(
  options: SubagentsDurableOptions,
  args: Intercom,
  base: { operationId: number; conversationId: number; message: string },
  to: string | string[],
  context: DurableContext,
) {
  const adapter = externalTransport(options);
  if (adapter === undefined) {
    throw new Error("External transport is not available for this conversation");
  }
  if (Array.isArray(to)) {
    const { sendBatch } = adapter;
    if (sendBatch === undefined) {
      throw new Error("External recipient arrays require sendBatch support; use a single target");
    }
    const intent = { ...base, to, ...sendOptions(args) };
    return { intent, dispatch: () => sendBatch.call(adapter, intent, context) };
  }
  const { sendMessage } = adapter;
  if (sendMessage !== undefined) {
    const intent = { ...base, to, ...sendOptions(args) };
    return { intent, dispatch: () => sendMessage.call(adapter, intent, context) };
  }
  if (args.device !== undefined || args.exact === true || args.attachments !== undefined) {
    throw new Error("External device, exact, and attachment sends require sendMessage support");
  }
  const intent = { ...base, to };
  return { intent, dispatch: () => adapter.send(intent, context) };
}

function scalarSendReply(to: string, op: number, receipt: Json | undefined): ToolExecutionResult {
  const targetLabel = humanLabel(to);
  const value = receipt ?? { operationId: op, deliveryUnknown: true };
  const status = sendStatus(receipt);
  const details = { action: "send", status, ...(targetLabel === undefined ? {} : { targetLabel }) };
  if (isJsonRecord(value) && (status === "uncertain" || status === "failed")) {
    const guidance = status === "uncertain" ? UNCERTAIN_GUIDANCE : FAILED_GUIDANCE;
    return {
      ...reply(
        { ...value, ...(status === "uncertain" ? { status } : {}), guidance },
        { ...details, guidance },
      ),
      isError: true,
    };
  }
  return reply(value, details);
}

function acceptedRequest(to: string, args: Intercom, row?: Record<string, Json>): AcceptedRequest {
  const recipient = row?.["recipient"];
  const reportedDevice = row?.["device"];
  const transport = row?.["transport"];
  const resolved = typeof recipient === "string" && recipient !== "";
  const device =
    typeof reportedDevice === "string" && reportedDevice !== "" ? reportedDevice : args.device;
  return {
    to,
    ...(resolved ? { recipient } : {}),
    ...(device === undefined ? {} : { device }),
    transport: typeof transport === "string" && transport !== "" ? transport : "external",
    ...(args.exact === true ? { exact: true } : {}),
  };
}

function acceptedRequests(
  args: Intercom,
  to: string | string[],
  receipt: Json | undefined,
  rows: Record<string, Json>[] | undefined,
): AcceptedRequest[] {
  if (rows !== undefined) {
    return rows.flatMap((row) =>
      row["accepted"] === true && typeof row["to"] === "string"
        ? [acceptedRequest(row["to"], args, row)]
        : [],
    );
  }
  if (typeof to !== "string") {
    return [];
  }
  const status = sendStatus(receipt);
  return status === "sent" || status === "queued"
    ? [acceptedRequest(to, args, isJsonRecord(receipt) ? receipt : undefined)]
    : [];
}

async function externalSend(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
  if (args.message === undefined || normalizeLine(args.message) === undefined) {
    throw new Error("External send requires a non-empty message");
  }
  const problem = sendContentProblem(args.message, args.attachments);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const { message } = args;
  const to = Array.isArray(args.to) ? batchTargets(args.to) : args.to;
  if (typeof to !== "string" && !Array.isArray(to)) {
    throw new Error("External send requires a recipient name (to)");
  }
  if (typeof to === "string") {
    validateTarget(to);
  }
  const base = { operationId: api.taskId, conversationId: api.conversationId, message };
  const reference = nestedSendReference(api, message);
  const { receipt, after, replayed } = await journaledSend(
    api,
    context,
    () => prepareSend(engine.options, args, base, to, context),
    reference !== undefined,
  );
  const rows = Array.isArray(to) ? batchRows(engine.equal, "send", to, receipt) : undefined;
  if (reference !== undefined && after !== undefined) {
    const requests = acceptedRequests(args, to, receipt, rows);
    if (requests.length > 0) {
      await api.commit(
        (tx) =>
          appendNestedSend(
            tx,
            api.conversationId,
            { reference, after, requests },
            replayed === true ? api.taskId : undefined,
          ),
        context,
      );
    }
  }
  return rows === undefined
    ? scalarSendReply(String(to), api.taskId, receipt)
    : batchReply("send", rows);
}

function previewLastRow(row: ExternalLastBatchRow) {
  if (row.skipped === true || lastFailed(row) || typeof row["text"] !== "string") {
    return;
  }
  const full = row["text"].trim();
  const { text, endOffset } = sliceUtf16Page(full, 0, 512);
  if (!hasVisibleText(text)) {
    return;
  }
  return {
    to: row.to,
    ...(row.recipient === undefined ? {} : { recipient: row.recipient }),
    text: endOffset < full.length ? `${text.toWellFormed()}…` : text.toWellFormed(),
  };
}

function lastBatchProgress(to: string[], api: ToolExecutionApi, context: DurableContext) {
  const details = api.details?.bind(api);
  if (details === undefined) {
    return;
  }
  const remaining = new Set(to);
  let latest: ReturnType<typeof previewLastRow>;
  const update = (row: ExternalLastBatchRow) => {
    if (context.abortSignal?.aborted === true || !remaining.delete(row.to)) {
      return;
    }
    latest = previewLastRow(row) ?? latest;
    // The SDK coalesces live details. Never wait for the UI before returning the batch.
    void details(
      {
        action: "last",
        progress: {
          completed: to.length - remaining.size,
          total: to.length,
          ...(latest === undefined ? {} : { latest }),
        },
      },
      context,
    ).catch(() => {
      // A closed or unavailable live slot doesn't change the read's result.
    });
  };
  return { update, finish: () => remaining.clear() };
}

async function externalLastBatch(
  engine: Engine,
  adapter: ExternalTransport | undefined,
  args: Intercom,
  targets: string[],
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
  if (adapter?.lastBatch === undefined) {
    throw new Error("External recipient arrays require lastBatch support; use a single target");
  }
  const to = batchTargets(targets);
  const firstReply = args.firstReply === true && adapter.lastBatchFirstReply === true;
  const input = {
    conversationId: api.conversationId,
    operationId: api.taskId,
    to,
    ...lastOptions(args),
    ...(firstReply ? { firstReply: true } : {}),
  };
  const progress = firstReply ? undefined : lastBatchProgress(to, api, context);
  try {
    const value =
      progress === undefined
        ? await adapter.lastBatch(input, context)
        : await adapter.lastBatch(input, context, progress.update);
    return batchReply("last", batchRows(engine.equal, "last", to, value));
  } finally {
    progress?.finish();
  }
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
      if (Array.isArray(args.to)) {
        return externalLastBatch(engine, adapter, args, args.to, api, context);
      }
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
