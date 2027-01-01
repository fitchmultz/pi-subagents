import { randomUUID } from "node:crypto";
import { normalizeLine } from "./message-format.ts";
import { contentProblem } from "./types.ts";
import { MAX_WORKING_ON_LENGTH, safeLabel } from "./validation.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
export function toolError(
  text: string,
  details: Readonly<Record<string, unknown>> = { error: true },
): ToolResultLike {
  return { content: [{ type: "text", text }], isError: true, details };
}
export function intercomCancelled(): ToolResultLike {
  return toolError("Intercom action cancelled.", { reasonCode: "cancelled" });
}
export function toolText(
  text: string,
  details: Readonly<Record<string, unknown>> = {},
): ToolResultLike {
  return { content: [{ type: "text", text }], isError: false, details };
}
function listingError(params: IntercomToolParams): ToolResultLike | undefined {
  const { action, scope, children, device, firstMatch } = params;
  if (firstMatch === true && (action !== "list" || device !== "all")) {
    return toolError(`'firstMatch: true' requires action:"list" and device:"all".`);
  }
  const to = typeof params.to === "string" ? params.to : undefined;
  if (device !== undefined && (action !== "list" || children === true)) {
    return toolError(
      `'device' is only valid for action='list', without 'children: true'; use intercom(${JSON.stringify({ action: "list", to, device, scope })}).`,
    );
  }
  const local = () => JSON.stringify({ action: "list", to, scope, children });
  if (scope !== undefined && action !== "list" && action !== "status") {
    return toolError(
      `'scope' is only valid for action='list' or action='status'; use intercom(${local()}).`,
    );
  }
  if (children !== undefined && action !== "list") {
    return toolError(`'children' is only valid for action='list'; use intercom(${local()}).`);
  }
  return;
}
function claimError(params: IntercomToolParams): ToolResultLike | undefined {
  if (params.action !== "claim") {
    return;
  }
  if (params.to !== undefined || params.attachments !== undefined) {
    return toolError("'to' and 'attachments' are not valid for action='claim'");
  }
  if (params.message === undefined) {
    return toolError(
      "Missing 'message' parameter for action='claim' (pass an empty string to clear)",
    );
  }
  const normalized = normalizeLine(params.message);
  if (normalized !== undefined && normalized.length > MAX_WORKING_ON_LENGTH) {
    return toolError(`Shorten the claim to ${MAX_WORKING_ON_LENGTH} UTF-16 code units or fewer.`);
  }
  return;
}
function sendArgumentError(params: IntercomToolParams): ToolResultLike | undefined {
  if (params.action !== "send") {
    return;
  }
  let problem: string | undefined;
  if (!validTargets(params.to)) {
    problem = "to must be a nonempty name or ID without control characters";
  } else if (params.message === undefined || params.message === "") {
    problem = "message must be nonempty";
  } else {
    problem = contentProblem(sendOptions(params));
  }
  if (problem === undefined) {
    return;
  }
  return toolError(
    `Message not sent: ${problem}. Correct the field and call intercom with action "send".`,
    {
      reasonCode: "invalid_input",
      messageId: randomUUID(),
      deliveryUnknown: false,
      accepted: false,
      delivered: false,
      nextActions: [{ action: "send", guidance: problem }],
    },
  );
}

function lastCall(
  to: string | readonly string[],
  { exact, entryId, offset, limit }: IntercomToolParams,
): string {
  let target = to;
  if (entryId !== undefined && typeof to !== "string") {
    target = hasMultipleTargets(to) ? "<peer>" : (to[0]?.trim() ?? "<peer>");
  }
  return `intercom(${JSON.stringify({ action: "last", to: target, exact, entryId, offset, limit })})`;
}

function validTarget(value: unknown): boolean {
  return safeLabel(value) && value.trim() !== "";
}

function validTargets(to: IntercomToolParams["to"]): boolean {
  return typeof to === "string"
    ? validTarget(to)
    : to !== undefined && to.length > 0 && to.every(validTarget);
}

function hasMultipleTargets(to: IntercomToolParams["to"]): boolean {
  if (to === undefined || typeof to === "string") {
    return false;
  }
  // Without looking up aliases, only identical spelling can guarantee one case-sensitive ID.
  const first = to[0]?.trim();
  return to.some((target) => target.trim() !== first);
}

function lastArgumentError(params: IntercomToolParams): ToolResultLike | undefined {
  const { to, entryId } = params;
  if (params.action === "last") {
    if (!validTargets(to)) {
      return toolError(
        to === undefined
          ? "Missing 'to' parameter"
          : "'to' must be a nonempty name or ID without control characters",
      );
    }
    if (entryId !== undefined && hasMultipleTargets(to)) {
      return toolError(
        "'entryId' belongs to one session. Pass one target, preferably as a string.",
      );
    }
    return;
  }
  const hasPageParam = params.offset !== undefined || params.limit !== undefined;
  if (params.action === "list" && params.entryId === undefined && hasPageParam) {
    return toolError(
      `limit/offset apply only to action:"last"; use to or omit children:true to narrow list.`,
    );
  }
  if (params.entryId !== undefined || hasPageParam) {
    return toolError(
      `'entryId', 'offset', and 'limit' are only valid for action='last'; use ${lastCall(params.to ?? "<peer>", params)}.`,
    );
  }
  return;
}

export function validateIntercomArguments(params: IntercomToolParams): ToolResultLike | undefined {
  if (params.firstReply !== undefined && (params.action !== "last" || !Array.isArray(params.to))) {
    return toolError(`'firstReply' is only valid for action:"last" with a target array.`);
  }
  if (params.exact === true && params.action !== "send" && params.action !== "last") {
    return toolError("'exact' is only valid for 'send' or 'last'.");
  }
  const error = lastArgumentError(params) ?? listingError(params);
  if (error !== undefined) {
    return error;
  }
  if (
    params.action !== "send" &&
    params.action !== "last" &&
    params.to !== undefined &&
    typeof params.to !== "string"
  ) {
    return toolError("'to' accepts multiple targets only for 'send' and 'last'.");
  }
  return claimError(params) ?? sendArgumentError(params);
}
export function sendOptions(params: IntercomToolParams): {
  readonly text: string;
  readonly attachments: IntercomToolParams["attachments"];
} {
  return {
    text: params.message ?? "",
    attachments: params.attachments,
  };
}
