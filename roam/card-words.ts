import type { MessageData } from "@earendil-works/pi-roam/v1";
import type { PaneConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { CardArgs, ItemCall, Label } from "@earendil-works/pi-roam/v1/web/transcript";
import { humanLabel, roamTools } from "../src/durable/peer-contract.ts";
import { isConversationKey } from "./checkpoint-entry.ts";
import { messages } from "./messages.ts";

function string(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

// A settled script may retain only a prefix. Read complete scalar fields from
// the start, never text that looks like a field inside a task or message.
function argumentsOf(args: CardArgs): Readonly<Record<string, unknown>> {
  if (args.kind === "object") {
    return args.value;
  }
  const fields: Record<string, unknown> = {};
  const field = /(?:\{|,)\s*"(\w+)"\s*:\s*("(?:[^"\\]|\\.)*"|\d+|true|false)/guy;
  for (const match of args.text.trimStart().matchAll(field)) {
    const [, key, raw] = match;
    if (key !== undefined && raw !== undefined) {
      try {
        fields[key] = JSON.parse(raw);
      } catch {
        break;
      }
    }
  }
  return fields;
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
    return displayName(args.name) ?? displayName(humanLabel(undefined, string(args.task)));
  }
  return tool === roamTools.intercom && (action === "send" || action === "last")
    ? displayName(args.to)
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
  decision: string | undefined;
  checkpoint: boolean;
  prompt: boolean;
  clearing: boolean;
};

function metadata(kept: ReturnType<typeof retained>, args: Readonly<Record<string, unknown>>) {
  const forked = kept("forked") ?? (args.context === "fork" || args.forkEntryId !== undefined);
  return {
    forked: forked === true,
    readOnly: (kept("readOnly") ?? args.readOnly) === true,
    model: string(kept("model")) ?? string(args.model),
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
  if (
    status === "stopping" ||
    status === "aborted" ||
    status === "failed" ||
    status === "answered" ||
    status === "unanswered"
  ) {
    return status;
  }
  if (kept("awaitingReview") === true) {
    return "review";
  }
  if (status !== undefined) {
    return status;
  }
  if (intercom && action === "send" && call.status === "error") {
    return receiptStatus(call) === "uncertain" ? "uncertain" : "failed";
  }
  return;
}

function sendState(status: string | undefined) {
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
  // Direct labels can lack a receipt. Complete arguments still show the batch.
  if (action === "handled" && Array.isArray(args.ids) && args.ids.length > 0) {
    return new Set(args.ids).size;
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
      : (string(kept("action")) ?? string(args.action) ?? "");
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
    decision: string(kept("decision")) ?? status,
    checkpoint: args.checkpointId !== undefined,
    prompt: typeof args.prompt === "string",
    clearing:
      status === "cleared" ||
      (status === undefined &&
        (call.args.kind === "object" ? (args.workingOn ?? "") === "" : args.workingOn === "")),
  };
}

function continuation({ decision, checkpoint, prompt }: Presentation, args: CardArgs) {
  if (decision === "queued") {
    return "queue";
  }
  // Direct labels get no details. With whole arguments, resume → decide
  // rejects stale fences and undelivered signals, so done without a prompt
  // proves approval. A cut argument preview might have lost the prompt.
  if (
    decision === "approved" ||
    (decision === undefined && checkpoint && !prompt && args.kind === "object")
  ) {
    return "approve";
  }
  if (decision === "steered" || decision === "corrected" || (checkpoint && prompt)) {
    return "steer";
  }
  return "continue";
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
        return messages.message(continuation(data, call.args), name, live);
      default:
        return messages.message(intercom ? "communicate" : "manage", live);
    }
  };
  const message = verb();
  return {
    kind: "agent",
    verb: message,
    ...(label === undefined || !message.params.includes(label) ? {} : { object: label }),
  };
}

export function failed(call: ItemCall): boolean {
  return call.status === "error" || call.status === "interrupted" || call.error !== undefined;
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
  if (action === "handled") {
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
  const { action, label, count, status, decision, intercom, forked, readOnly, model } =
    presentation(call);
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
    } else if (action === "continue") {
      result = decision;
    }
    return messages.message("result", label ?? "", result ?? "");
  }
  return;
}
