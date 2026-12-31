import type { MessageData } from "@earendil-works/pi-roam/v1";
import type { PaneConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { CardArgs, ItemCall, Label } from "@earendil-works/pi-roam/v1/web/transcript";
import { humanLabel, roamTools } from "../src/durable/peer-contract.ts";
import { normalizeLine } from "../src/durable/state.ts";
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
  if (stack.length !== 0) {
    return -1;
  }
  try {
    JSON.parse(text.slice(start, pos));
    return pos;
  } catch {
    return -1;
  }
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

function scanValue(text: string, start: number): ScannedValue | undefined {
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
    return end === -1 ? undefined : { end, store: false };
  }
  return scanKeywordOrNumber(text, start);
}

// A settled script may retain only a prefix. Read complete scalar fields from
// the start, skipping balanced containers, never text inside a task or message.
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
    const scanned = scanValue(text, pos);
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

function fallbackName(tool: string, action: string, args: Readonly<Record<string, unknown>>) {
  if (tool === roamTools.delegate) {
    return displayName(args["name"]) ?? displayName(humanLabel(undefined, string(args["task"])));
  }
  return tool === roamTools.intercom && (action === "send" || action === "last")
    ? displayName(args["to"])
    : undefined;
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

function parsedReceipt(raw: string | undefined): object | undefined {
  if (raw?.trimStart().startsWith("{") !== true) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    // A cut receipt isn't a complete status or message to show in the card.
    return;
  }
}

function receiptField(raw: string | undefined, key: "status" | "reason") {
  const receipt = parsedReceipt(raw);
  return receipt !== undefined && key in receipt ? string(Reflect.get(receipt, key)) : undefined;
}

function receiptStatus(call: ItemCall) {
  return receiptField(call.output, "status") ?? receiptField(call.error, "status");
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
    action === "send" &&
    (call.status === "error" ||
      (call.status !== "cancelled" && call.status !== "interrupted" && call.error !== undefined))
  ) {
    return receiptStatus(call) === "uncertain" ? "uncertain" : "failed";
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
  if (intercom && (action === "send" || action === "last") && Array.isArray(targets)) {
    return new Set(targets).size;
  }
  // Direct labels can lack a receipt. Complete arguments still show the batch.
  if (action === "handled" && Array.isArray(args["ids"]) && args["ids"].length > 0) {
    return new Set(args["ids"]).size;
  }
  return;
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
  return {
    action,
    label,
    intercom,
    status,
    conversation: isConversationKey(conversation) ? conversation : undefined,
    count: retainedCount(kept, args, intercom, action),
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

function batchVerb({ action, intercom, count }: Presentation, cancelled: boolean, live: boolean) {
  if (!intercom || count === undefined || (action !== "send" && action !== "last")) {
    return;
  }
  return cancelled
    ? messages.message("cancelled")
    : messages.message(action === "send" ? "batchSend" : "batchLast", count, live);
}

export function words(call: ItemCall, running = false): Label {
  // Roam calls describe even on failed, interrupted, and parked steps. Its own
  // status marker says how the attempt ended; only a done or cancelled call is terminal.
  const live =
    running ||
    (call.status !== "done" && call.status !== "cancelled") ||
    (call.status !== "cancelled" && call.error !== undefined);
  const data = presentation(call);
  const { action, label, status, intercom, clearing } = data;
  const name = label ?? "";
  const verb = () => {
    if (call.status === "cancelled") {
      return cancelledVerb(action, name);
    }
    if (action === "send" && status === "uncertain") {
      return messages.message("uncertainMessage", name);
    }
    if (action === "send" && status === "failed") {
      return messages.message("failedMessage", name);
    }
    if (!live && action === "send" && status === "queued") {
      return messages.message("queuedMessage", name);
    }
    switch (action) {
      case "delegate":
        return messages.message("delegate", name, live);
      case "inspect":
      case "stop":
      case "send":
      case "last":
        return messages.message(action, name, live);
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
  const message =
    batchVerb(data, call.status === "cancelled", live && status === undefined) ?? verb();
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
  const { action, status } = presentation(call);
  return action === "send" && status === "uncertain" ? messages.message("uncertain") : undefined;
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

function countDescription(action: string, intercom: boolean, count: number) {
  if (action === "handled" || (intercom && (action === "send" || action === "last"))) {
    return ""; // The headline already includes the count.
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
  const { action, label, count, status, intercom, forked, readOnly, model } = presentation(call);
  if (count !== undefined) {
    return countDescription(action, intercom, count);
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
