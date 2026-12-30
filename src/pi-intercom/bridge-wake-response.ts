import { isRecord } from "../shared/unknown.ts";
import { BODY_LIMIT } from "./bridge-protocol.ts";

type Rejection =
  | { scope: "receiver"; reason: "automation_disabled" | "gone" | "method_not_allowed" }
  | { scope: "credential"; reason: "auth_rejected" | "ip_denied" }
  | { scope: "message"; reason: "payload_rejected" | "payload_too_large" | "idempotency_conflict" }
  | {
      scope: "transient";
      reason:
        | "rate_limited"
        | "upstream_timeout"
        | "server_error"
        | "payload_too_large"
        | "unclassified";
    }
  | { scope: "unclassified"; reason: "unclassified" };

// RFC 9110: delay-seconds or HTTP-date (including the two obsolete wire formats).
function retryAfter(header: string | null): number | undefined {
  const value = header?.trim();
  if (value === undefined) {
    return;
  }
  const now = Date.now();
  if (/^\d+$/.test(value)) {
    return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER - now);
  }
  if (
    !/^(?:[A-Za-z]+, \d{2}(?: [A-Za-z]{3} \d{4}|-[A-Za-z]{3}-\d{2}) \d\d:\d\d:\d\d GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d\d:\d\d:\d\d \d{4})$/.test(
      value,
    )
  ) {
    return;
  }
  const date = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function diagnosis(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader({ mode: "byob" });
  if (!reader) {
    return {};
  }
  try {
    // Fetch byte streams can fill one caller-sized buffer. Never parse a truncated prefix.
    const { value } = await reader.read(new Uint8Array(BODY_LIMIT + 1), { min: BODY_LIMIT + 1 });
    if (!value || value.byteLength > BODY_LIMIT) {
      return {};
    }
    try {
      const raw: unknown = JSON.parse(new TextDecoder().decode(value));
      return isRecord(raw) ? raw : {};
    } catch {
      return {};
    }
  } finally {
    await reader.cancel().catch(() => {
      // Cancellation of an already-errored stream must not replace its diagnosis.
    });
  }
}

function disabled(body: Record<string, unknown>, url: string): boolean {
  if (body["success"] !== false || typeof body["error"] !== "string") {
    return false;
  }
  const id = /^Automation ([^\s/]+) is disabled$/.exec(body["error"])?.[1];
  const configured = /^\/automations\/webhook\/([^/]+)\/?$/.exec(new URL(url).pathname)?.[1];
  return id !== undefined && (configured === undefined || configured === id);
}

function badRequest(body: Record<string, unknown>, url: string): Rejection {
  if (disabled(body, url)) {
    return { scope: "receiver", reason: "automation_disabled" };
  }
  const code = body["code"] ?? body["error"];
  return code === "invalid_payload" || code === "invalid_json"
    ? { scope: "message", reason: "payload_rejected" }
    : { scope: "unclassified", reason: "unclassified" };
}

function classify(
  status: number,
  body: Record<string, unknown>,
  url: string,
  temporary: boolean,
): Rejection {
  const code = body["code"] ?? body["error"];
  switch (status) {
    case 400:
      return badRequest(body, url);
    case 401:
      return { scope: "credential", reason: "auth_rejected" };
    case 403:
      if (code === "team_ip_allowlist_violation") {
        return { scope: "credential", reason: "ip_denied" };
      }
      break;
    case 405:
      return { scope: "receiver", reason: "method_not_allowed" };
    case 408:
      return { scope: "transient", reason: "upstream_timeout" };
    case 410:
      return { scope: "receiver", reason: "gone" };
    case 413:
      return { scope: temporary ? "transient" : "message", reason: "payload_too_large" };
    case 422:
      if (code === "idempotency_conflict" || code === "idempotency_key_conflict") {
        return { scope: "message", reason: "idempotency_conflict" };
      }
      break;
    case 429:
      return { scope: "transient", reason: "rate_limited" };
    default:
      if (status >= 500) {
        return { scope: "transient", reason: "server_error" };
      }
  }
  return { scope: status < 400 ? "transient" : "unclassified", reason: "unclassified" };
}

/** Only fixed classifications and numeric delays cross the receiver trust boundary. */
export async function wakeRejection(
  response: Response,
  url: string,
): Promise<Rejection & { retryAfterMs: number | undefined }> {
  const retryAfterMs = retryAfter(response.headers.get("retry-after"));
  try {
    const body = await diagnosis(response);
    return { ...classify(response.status, body, url, retryAfterMs !== undefined), retryAfterMs };
  } catch {
    // A broken body cannot prove a message-specific rejection. Preserve known status and delay.
    return { ...classify(response.status, {}, url, retryAfterMs !== undefined), retryAfterMs };
  }
}
