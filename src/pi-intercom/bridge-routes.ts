import type { IncomingMessage } from "node:http";
import { isUnknownArray, type UnknownRecord } from "../shared/unknown.ts";
import type { BrokerTarget } from "./broker/targets.ts";
import { Fault, INBOX_COUNT, label, object, text } from "./bridge-protocol.ts";
import { body } from "./bridge-http.ts";
import { isLastMessageQuery, LAST_MESSAGE_PAGE_LIMIT, type LastMessageQuery } from "./types.ts";

export type Operation =
  | { readonly route: "GET /v1/list"; readonly recovery?: 1 }
  | { readonly route: "POST /v1/register" }
  | {
      readonly route: "GET /v1/inbox";
      readonly after: number;
      readonly limit: number;
      readonly waitMs: number;
    }
  | { readonly route: "POST /v1/ack"; readonly ids: readonly string[] }
  | (BrokerTarget & { readonly route: "POST /v1/last"; readonly query: LastMessageQuery })
  | (BrokerTarget & {
      readonly route: "POST /v1/send";
      readonly message: string;
      readonly messageId?: string | undefined;
    });
type Route = Operation["route"];

export function cancellationScopeFor(route: Route): "request" | "session" {
  switch (route) {
    case "GET /v1/list":
    case "GET /v1/inbox":
    case "POST /v1/last":
      return "request";
    case "POST /v1/register":
    case "POST /v1/ack":
    case "POST /v1/send":
      return "session";
  }
}

const fields = {
  "GET /v1/list": [],
  "GET /v1/inbox": [],
  "POST /v1/register": [],
  "POST /v1/ack": ["ids"],
  "POST /v1/last": ["to", "exact", "entryId", "offset", "limit"],
  "POST /v1/send": [
    "to",
    "exact",
    "message",
    "messageId",
    // Accepted and ignored during the companion grok-pi-bridge (GPB-202) cutover:
    // pre-cutover box/peer-delivery.mjs:59 passes `--passive` and box/pi:131 passes `--reply-to`
    // while grok-pi-bridge CI pins a released pi-subagents commit SHA.
    "passive",
    "expectsReply",
    "replyTo",
    "delivery",
    "queueMode",
    "threadId",
  ],
};
function isRoute(route: string): route is Route {
  return Object.hasOwn(fields, route);
}
export function routeFor(req: IncomingMessage): Route {
  if (
    req.headers.origin !== undefined ||
    Object.keys(req.headers).some((key) => key.startsWith("sec-fetch-"))
  ) {
    throw new Fault(403, "browser_forbidden", "Browser access is not supported.");
  }
  const route = `${req.method ?? ""} ${(req.url ?? "").split("?")[0] ?? ""}`;
  if (!isRoute(route)) {
    throw new Fault(404, "not_found", "Unknown method or path.");
  }
  if (req.url?.includes("?") === true && route !== "GET /v1/inbox" && route !== "GET /v1/list") {
    throw new Fault(
      400,
      "invalid_input",
      "Query parameters are only supported for list and inbox.",
    );
  }
  checkGetBody(req);
  return route;
}
function checkGetBody(req: IncomingMessage): void {
  if (
    req.method === "GET" &&
    (req.headers["transfer-encoding"] !== undefined ||
      (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0"))
  ) {
    throw new Fault(400, "invalid_input", "GET requests must not have a body.");
  }
}
function queryFor(req: IncomingMessage, allowed: readonly string[]): URLSearchParams {
  const query = new URL(req.url ?? "", "https://127.0.0.1").searchParams;
  if ([...query.keys()].some((key) => !allowed.includes(key) || query.getAll(key).length !== 1)) {
    throw new Fault(400, "invalid_input", "Unknown or repeated query parameter.");
  }
  return query;
}
function inboxQuery(req: IncomingMessage): Extract<Operation, { readonly route: "GET /v1/inbox" }> {
  const query = queryFor(req, ["after", "limit", "waitMs"]);
  const after = query.get("after") ?? "0";
  const limit = query.get("limit") ?? String(INBOX_COUNT);
  const waitMs = query.get("waitMs") ?? "0";
  if (
    !/^(0|[1-9]\d{0,15})$/.test(after) ||
    !Number.isSafeInteger(Number(after)) ||
    !/^[1-9]\d{0,2}$/.test(limit) ||
    Number(limit) > INBOX_COUNT ||
    !/^(0|[1-9]\d{0,3}|10000)$/.test(waitMs)
  ) {
    throw new Fault(
      400,
      "invalid_input",
      "after must be a nonnegative safe integer cursor; limit must be 1..256; waitMs must be 0..10000.",
    );
  }
  return {
    route: "GET /v1/inbox",
    after: Number(after),
    limit: Number(limit),
    waitMs: Number(waitMs),
  };
}
export async function operationFor(
  req: IncomingMessage,
  route: Route,
  signal: AbortSignal,
): Promise<Operation> {
  const raw = req.method === "POST" ? await body(req, signal) : {};
  switch (route) {
    case "GET /v1/list": {
      const recovery = queryFor(req, ["recovery"]).get("recovery");
      if (recovery === null) {
        return { route };
      }
      if (recovery !== "1") {
        throw new Fault(400, "invalid_input", "recovery must be 1.");
      }
      return { route, recovery: 1 };
    }
    case "POST /v1/register":
      object(raw, fields[route]);
      return { route };
    case "GET /v1/inbox":
      return inboxQuery(req);
    case "POST /v1/ack": {
      const input = object(raw, fields[route]);
      if (!isUnknownArray(input["ids"]) || input["ids"].length > INBOX_COUNT) {
        throw new Fault(400, "invalid_input", "ids must be an array of at most 256 message IDs.");
      }
      return { route, ids: [...new Set(input["ids"].map((id) => label(id, "message ID")))] };
    }
    case "POST /v1/send":
      return send(raw);
    case "POST /v1/last":
      return last(raw, route);
  }
}
function target({ to: value, exact }: UnknownRecord): BrokerTarget {
  if (exact !== undefined && typeof exact !== "boolean") {
    throw new Fault(400, "invalid_input", "exact must be a boolean.");
  }
  const to = label(value, "to");
  return exact === true ? { to, exact } : { to: to.trim() };
}
function last(raw: unknown, route: "POST /v1/last"): Operation {
  const input = object(raw, fields[route]);
  const { offset, limit, entryId } = input;
  if (!isLastMessageQuery(input)) {
    throw new Fault(
      400,
      "invalid_input",
      `offset must be a nonnegative safe integer; limit must be 1..${LAST_MESSAGE_PAGE_LIMIT}.`,
    );
  }
  return {
    route,
    ...target(input),
    query: {
      entryId: entryId === undefined ? undefined : label(entryId, "entryId"),
      offset: typeof offset === "number" ? offset : undefined,
      limit: typeof limit === "number" ? limit : undefined,
    },
  };
}
function send(raw: unknown): Extract<Operation, { readonly route: "POST /v1/send" }> {
  const input = object(raw, fields["POST /v1/send"]);
  return {
    route: "POST /v1/send",
    ...target(input),
    message: text(input["message"]),
    messageId:
      input["messageId"] === undefined ? undefined : label(input["messageId"], "message ID"),
  };
}
