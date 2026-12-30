import { randomUUID } from "node:crypto";
import type { DeviceTarget } from "./devices.ts";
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
export function toolText(
  text: string,
  details: Readonly<Record<string, unknown>> = {},
): ToolResultLike {
  return { content: [{ type: "text", text }], isError: false, details };
}
function listingError(params: IntercomToolParams): ToolResultLike | undefined {
  const { action, scope, children, device, to } = params;
  if (
    device !== undefined &&
    (action !== "list" || scope !== undefined || children !== undefined)
  ) {
    return toolError(
      `'device' is only valid for action='list', without 'scope' and 'children'; use intercom(${JSON.stringify({ action: "list", to, device })}).`,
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
  if (!safeLabel(params.to) || params.to.trim() === "") {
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

function lastCall(to: string, { entryId, offset, limit }: IntercomToolParams): string {
  return `intercom(${JSON.stringify({ action: "last", to, entryId, offset, limit })})`;
}

export function remoteLastError(
  { name, device }: Pick<DeviceTarget, "name" | "device">,
  params: IntercomToolParams,
): ToolResultLike {
  return toolError(
    `last is local-only. No history read. Run ${lastCall(name, params)} on ${device}.`,
  );
}

function lastArgumentError(params: IntercomToolParams): ToolResultLike | undefined {
  if (params.action === "last") {
    return safeLabel(params.to) && params.to.trim() !== ""
      ? undefined
      : toolError(
          params.to === undefined
            ? "Missing 'to' parameter"
            : "'to' must be a nonempty name or ID without control characters",
        );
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
  return (
    lastArgumentError(params) ??
    listingError(params) ??
    claimError(params) ??
    sendArgumentError(params)
  );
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
