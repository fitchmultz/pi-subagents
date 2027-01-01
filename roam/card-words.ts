import type { MessageData } from "@earendil-works/pi-roam/v1";
import type { PaneConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { CardArgs, ItemCall, Label } from "@earendil-works/pi-roam/v1/web/transcript";
import { humanLabel, roamTools } from "../src/durable/peer-contract.ts";
import { normalizeLine } from "../src/durable/state.ts";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";
import { isConversationKey } from "./report-entry.ts";
import { messages } from "./messages.ts";

function string(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

export function claimText(args: Readonly<Record<string, unknown>>): string {
  return string(args["workingOn"]) ?? string(args["message"]) ?? "";
}

const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function skipSpace(text: string, index: number): number {
  let pos = index;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      break;
    }
    pos++;
  }
  return pos;
}

function isDelimiter(text: string, index: number): boolean {
  if (index >= text.length) {
    return false;
  }
  const ch = text[index];
  return ch === "," || ch === "}" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function scanStringEnd(text: string, start: number): number {
  let pos = start + 1;
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code === 0x22) {
      return pos + 1;
    }
    if (code === 0x5c) {
      pos += 2;
      continue;
    }
    if (code < 0x20) {
      return -1;
    }
    pos++;
  }
  return -1;
}

function scanContainerEnd(text: string, start: number): number {
  const stack: string[] = [text[start] === "{" ? "}" : "]"];
  let pos = start + 1;
  while (pos < text.length && stack.length > 0) {
    const ch = text[pos];
    if (ch === '"') {
      pos = scanStringEnd(text, pos);
      if (pos === -1) {
        return -1;
      }
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) {
        return -1;
      }
    }
    pos++;
  }
  return stack.length === 0 ? pos : -1;
}

type ScannedValue = { end: number; store: boolean; value?: unknown };

function scanKeywordOrNumber(text: string, start: number): ScannedValue | undefined {
  for (const [token, value] of [
    ["true", true],
    ["false", false],
    ["null", null],
  ] as const) {
    if (text.startsWith(token, start)) {
      const end = start + token.length;
      return end === text.length || isDelimiter(text, end)
        ? { end, store: true, value }
        : undefined;
    }
  }
  JSON_NUMBER.lastIndex = start;
  const match = JSON_NUMBER.exec(text);
  if (match === null) {
    return undefined;
  }
  const end = start + match[0].length;
  if (!isDelimiter(text, end)) {
    return undefined;
  }
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? { end, store: true, value: parsed } : undefined;
}

function scanValue(text: string, start: number, key: string): ScannedValue | undefined {
  const ch = text[start];
  if (ch === '"') {
    const end = scanStringEnd(text, start);
    if (end === -1) {
      return undefined;
    }
    try {
      return { end, store: true, value: JSON.parse(text.slice(start, end)) };
    } catch {
      return undefined;
    }
  }
  if (ch === "{" || ch === "[") {
    const end = scanContainerEnd(text, start);
    if (end === -1) {
      return;
    }
    try {
      const value: unknown = JSON.parse(text.slice(start, end));
      const store =
        key === "to" && isUnknownArray(value) && value.every((part) => typeof part === "string");
      return { end, store, value };
    } catch {
      return;
    }
  }
  return scanKeywordOrNumber(text, start);
}

// A settled script may retain only a prefix. Read complete scalars and recipient
// lists from the start, never text inside a task or message.
function readFields(text: string): Readonly<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  let pos = skipSpace(text, 0);
  if (text[pos] !== "{") {
    return fields;
  }
  pos = skipSpace(text, pos + 1);
  while (pos < text.length && text[pos] !== "}") {
    if (text[pos] !== '"') {
      break;
    }
    const keyEnd = scanStringEnd(text, pos);
    if (keyEnd === -1) {
      break;
    }
    let key: unknown;
    try {
      key = JSON.parse(text.slice(pos, keyEnd));
    } catch {
      break;
    }
    if (typeof key !== "string") {
      break;
    }
    pos = skipSpace(text, keyEnd);
    if (text[pos] !== ":") {
      break;
    }
    pos = skipSpace(text, pos + 1);
    if (pos >= text.length) {
      break;
    }
    const scanned = scanValue(text, pos, key);
    if (scanned === undefined) {
      break;
    }
    if (scanned.store && key !== "__proto__") {
      fields[key] = scanned.value;
    }
    pos = skipSpace(text, scanned.end);
    if (text[pos] === ",") {
      pos = skipSpace(text, pos + 1);
      continue;
    }
    break;
  }
  return fields;
}

function argumentsOf(args: CardArgs): Readonly<Record<string, unknown>> {
  return args.kind === "object" ? args.value : readFields(args.text);
}

function displayName(value: unknown) {
  const name = humanLabel(string(value));
  return name !== undefined &&
    !/^(?:agent-\d+|\d+|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/iu.test(name)
    ? name
    : undefined;
}

function isMessageAction(action: string): action is "send" | "last" {
  return action === "send" || action === "last";
}

function fallbackName(tool: string, action: string, args: Readonly<Record<string, unknown>>) {
  if (tool === roamTools.delegate) {
    return displayName(args["name"]) ?? displayName(humanLabel(undefined, string(args["task"])));
  }
  if (tool === roamTools.intercom && isMessageAction(action)) {
    const to = args["to"];
    return displayName(isUnknownArray(to) && new Set(to).size === 1 ? to[0] : to);
  }
  return;
}

function retained(call: ItemCall) {
  const details =
    typeof call.details === "object" && call.details !== null && !Array.isArray(call.details)
      ? call.details
      : undefined;
  return (key: string) => call.subject?.[key] ?? details?.[key];
}

type Presentation = {
  action: string;
  label: string | undefined;
  intercom: boolean;
  status: string | undefined;
  conversation: PaneConversation["conversation"] | undefined;
  count: number | undefined;
  skipped: number | undefined;
  forked: boolean;
  readOnly: boolean;
  model: string | undefined;
  clearing: boolean;
};

function metadata(kept: ReturnType<typeof retained>, args: Readonly<Record<string, unknown>>) {
  const forked =
    kept("forked") ?? (args["context"] === "fork" || args["forkEntryId"] !== undefined);
  return {
    forked: forked === true,
    readOnly: (kept("readOnly") ?? args["readOnly"]) === true,
    model: string(kept("model")) ?? string(args["model"]),
  };
}

function parsedReceipt(raw: string | undefined) {
  if (raw?.trimStart().startsWith("{") !== true) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // A cut receipt isn't a complete status or message to show in the card.
    return;
  }
}

function uncertainReceipt(raw: string | undefined): boolean {
  const receipt = parsedReceipt(raw);
  const rows = receipt?.["results"];
  return (
    receipt?.["status"] === "uncertain" ||
    (isUnknownArray(rows) && rows.some((row) => isRecord(row) && row["deliveryUnknown"] === true))
  );
}

function callStatus(
  kept: ReturnType<typeof retained>,
  intercom: boolean,
  action: string,
  call: ItemCall,
) {
  const status = string(kept("status"));
  if (status !== undefined) {
    return status;
  }
  if (
    intercom &&
    isMessageAction(action) &&
    (call.status === "error" ||
      (call.status !== "cancelled" && call.status !== "interrupted" && call.error !== undefined))
  ) {
    return action === "send" && (uncertainReceipt(call.output) || uncertainReceipt(call.error))
      ? "uncertain"
      : "failed";
  }
  return;
}

export function sendState(status: string | undefined): string | undefined {
  if (status === "queued") {
    return "messageQueued";
  }
  if (status === "pending") {
    return "sent";
  }
  return status;
}

function retainedCount(
  kept: ReturnType<typeof retained>,
  args: Readonly<Record<string, unknown>>,
  intercom: boolean,
  action: string,
) {
  const count = kept(intercom || action === "handled" ? "count" : "total");
  if (typeof count === "number") {
    return count;
  }
  const targets = args["to"];
  if (intercom && isMessageAction(action) && Array.isArray(targets)) {
    return new Set(targets).size;
  }
  // Direct labels can lack a receipt. Complete arguments still show the batch.
  if (action === "handled" && Array.isArray(args["ids"]) && args["ids"].length > 0) {
    return new Set(args["ids"]).size;
  }
  return;
}

function skippedCount(value: unknown, total: number | undefined) {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    total !== undefined &&
    value <= total
    ? value
    : undefined;
}

export function presentation(call: ItemCall): Presentation {
  const args = argumentsOf(call.args);
  const kept = retained(call);
  const intercom = call.name === roamTools.intercom;
  const action =
    call.name === roamTools.delegate
      ? "delegate"
      : (string(kept("action")) ?? string(args["action"]) ?? "");
  const label =
    string(kept("label")) ?? string(kept("targetLabel")) ?? fallbackName(call.name, action, args);
  const conversation = kept("conversation");
  const status = callStatus(kept, intercom, action, call);
  const count = retainedCount(kept, args, intercom, action);
  return {
    action,
    label,
    intercom,
    status,
    conversation: isConversationKey(conversation) ? conversation : undefined,
    count,
    skipped: intercom && action === "last" ? skippedCount(kept("skipped"), count) : undefined,
    ...metadata(kept, args),
    clearing:
      status === "cleared" ||
      (status === undefined &&
        (call.args.kind === "object"
          ? normalizeLine(claimText(args)) === undefined
          : typeof args["workingOn"] === "string" &&
            normalizeLine(args["workingOn"]) === undefined)),
  };
}

function continuation(status: string | undefined) {
  if (status === "queued") {
    return "queue";
  }
  return status === "steered" ? "steer" : "continue";
}

function cancelledVerb(action: string, name: string) {
  if (action === "send") {
    return messages.message("cancelledMessage", name);
  }
  if (action === "delegate") {
    return messages.message("cancelledDelegation", name);
  }
  return messages.message("cancelled");
}

function batchVerb(
  { action, intercom, count, label, status, skipped }: Presentation,
  call: ItemCall,
  live: boolean,
) {
  if (!intercom || count === undefined || !isMessageAction(action)) {
    return;
  }
  if (call.status === "done" && skipped !== undefined) {
    return messages.message("batchLastSkipped", count, skipped);
  }
  return call.status === "cancelled"
    ? messages.message("cancelled")
    : messages.message(
        action === "send" ? "batchSend" : "batchLast",
        count,
        count === 1 ? (label ?? "") : "",
        live,
        call.status === "interrupted" ? "interrupted" : (sendState(status) ?? ""),
      );
}

function messageVerb(
  action: "send" | "last",
  name: string,
  status: string | undefined,
  phase: ItemCall["status"],
  live: boolean,
) {
  if (phase === "interrupted") {
    return messages.message("interrupted");
  }
  if (action === "last") {
    return status === "failed"
      ? messages.message("failedLast", name)
      : messages.message("last", name, live);
  }
  switch (status) {
    case "uncertain":
      return messages.message("uncertainMessage", name);
    case "failed":
      return messages.message("failedMessage", name);
    case "queued":
      return messages.message("queuedMessage", name);
    case undefined:
    default:
      return messages.message("send", name, live);
  }
}

export function words(call: ItemCall, running = false): Label {
  const data = presentation(call);
  const { action, label, status, intercom, clearing } = data;
  const live =
    intercom && isMessageAction(action)
      ? status === undefined &&
        (call.status === "pending" || call.status === "running" || call.status === "parked")
      : running ||
        (call.status !== "done" && call.status !== "cancelled") ||
        (call.status !== "cancelled" && call.error !== undefined);
  const name = label ?? "";
  const verb = () => {
    if (call.status === "cancelled") {
      return cancelledVerb(action, name);
    }
    switch (action) {
      case "delegate":
        return messages.message("delegate", name, live);
      case "inspect":
      case "stop":
        return messages.message(action, name, live);
      case "send":
      case "last":
        return messageVerb(action, name, status, call.status, live);
      case "handled":
        return data.count === undefined
          ? messages.message("handled", name, live)
          : messages.message("handledRuns", data.count, live);
      case "list":
        return messages.message(intercom ? "listPeers" : "list", live);
      case "unhandled":
        return messages.message("listUnhandled", live);
      case "claim":
        return messages.message(clearing ? "clear" : "update", live);
      case "status":
        return messages.message("status", live);
      case "continue":
        return messages.message(continuation(status), name, live);
      default:
        return messages.message(intercom ? "communicate" : "manage", live);
    }
  };
  const message = batchVerb(data, call, live) ?? verb();
  return {
    kind: "agent",
    verb: message,
    ...(label === undefined || !message.params.includes(label) ? {} : { object: label }),
  };
}

export function failed(call: ItemCall): boolean {
  return (
    call.status === "error" ||
    call.status === "interrupted" ||
    (call.status !== "cancelled" && call.error !== undefined)
  );
}

export function failure(call: ItemCall): MessageData | undefined {
  const { action, intercom, status } = presentation(call);
  if (intercom && isMessageAction(action)) {
    if (status === "uncertain") {
      return messages.message("uncertain");
    }
    if (status === "failed") {
      return messages.message("failedBadge");
    }
  }
  return;
}

export function refusalReason(call: ItemCall): string | undefined {
  function reason(value: unknown) {
    if (typeof value === "object" && value !== null && "reason" in value) {
      const text = string(value.reason)?.trim();
      return text === "" ? undefined : text?.toWellFormed();
    }
    return;
  }
  return (
    reason(call.details) ?? reason(parsedReceipt(call.output)) ?? reason(parsedReceipt(call.error))
  );
}

function countDescription(
  call: ItemCall,
  { action, intercom, status, skipped }: Presentation,
  count: number,
) {
  if (intercom && isMessageAction(action)) {
    if (skipped !== undefined && call.details === undefined) {
      return messages.message("batchLastSkipped", count, skipped);
    }
    return call.details === undefined && status !== undefined
      ? messages.message("result", "", sendState(status) ?? status)
      : "";
  }
  if (action === "handled") {
    return "";
  }
  const runs = action === "unhandled" ? "unhandled" : "runs";
  return messages.message(intercom ? "peers" : runs, count);
}

export function description(call: ItemCall): MessageData | "" | undefined {
  if (failed(call)) {
    // The panel owns the error. Suppress the steps view's raw first-line fallback.
    return "";
  }
  if (call.status === "cancelled") {
    return messages.message("stopped");
  }
  if (call.status !== "done") {
    return;
  }
  const data = presentation(call);
  const { action, label, count, status, forked, readOnly, model } = data;
  if (count !== undefined) {
    return countDescription(call, data, count);
  }
  if (action === "delegate") {
    return messages.message("delegation", forked, readOnly, model ?? "");
  }
  if (status !== undefined || label !== undefined) {
    let result = status;
    if (action === "send") {
      result = sendState(status);
    } else if (action === "continue" && status === "pending") {
      result = "continued";
    }
    return messages.message("result", label ?? "", result ?? "");
  }
  return;
}
