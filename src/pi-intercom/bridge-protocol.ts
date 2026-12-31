import { errorMessage, isRecord, type UnknownRecord } from "../shared/unknown.ts";
import { AuditFile } from "./bridge-audit.ts";

export const BODY_LIMIT = 64 * 1024;
export const INBOX_COUNT = 256;
export const INBOX_BYTES = 4 * 1024 * 1024;

export class Fault extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: UnknownRecord;
  constructor(status: number, code: string, message: string, details: UnknownRecord = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function object(value: unknown, fields: readonly string[]): UnknownRecord {
  if (!isRecord(value)) {
    throw new Fault(400, "invalid_input", "Expected a JSON object.");
  }
  const unknown = Object.keys(value).find((key) => !fields.includes(key));
  if (unknown !== undefined) {
    throw new Fault(
      400,
      "invalid_input",
      `Unknown field ${JSON.stringify(label(unknown, "field name", 128))}.`,
    );
  }
  return value;
}

export function label(value: unknown, field: string, max = 512): string {
  // Labels are single-line identifiers and paths; reject C0/C1 controls, DEL, and Unicode line breaks.
  const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > max ||
    controls.test(value)
  ) {
    throw new Fault(400, "invalid_input", `Invalid ${field}.`);
  }
  return value;
}

export function text(value: unknown): string {
  // Message text permits tab/newline/CR, but rejects other C0/C1 controls and DEL.
  const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
  if (typeof value !== "string" || value.trim() === "" || controls.test(value)) {
    throw new Fault(400, "invalid_input", "Invalid message.");
  }
  return value;
}

export function fingerprint(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(?:[a-fA-F0-9]{64}|(?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2})$/.test(value)
  ) {
    throw new Fault(400, "invalid_input", "Invalid SHA256 certificate fingerprint.");
  }
  return value.replaceAll(":", "").toUpperCase();
}

export function cancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    signal.throwIfAborted();
  }
}

export function wait<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      cleanup();
      try {
        signal.throwIfAborted();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(errorMessage(error)));
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(error instanceof Error ? error : new Error(errorMessage(error)));
        },
      )
      .catch((error: unknown) => {
        reject(error instanceof Error ? error : new Error(errorMessage(error)));
      });
    if (signal.aborted) {
      abort();
    }
  });
}

type LogSink =
  | { readonly kind: "writable" }
  | { readonly kind: "backpressured"; readonly lost: number };
let logSink: LogSink = { kind: "writable" };
let audit: { readonly file: AuditFile; lost: number } | undefined;

/** Sends every later audit event to a private, size-rotated file instead of stdout. */
export function auditTo(path: string, protectedPaths: readonly string[] = []): void {
  const file = new AuditFile(path, protectedPaths);
  if (audit === undefined) {
    process.once("exit", () => audit?.file[Symbol.dispose]());
  } else {
    audit.file[Symbol.dispose]();
  }
  audit = { file, lost: 0 };
}

/** Revalidates the active audit file against protected configuration, TLS, and wake paths. */
export function checkAuditProtectedPaths(protectedPaths: readonly string[], commit = true): void {
  audit?.file.assertNotAliased(protectedPaths, commit);
}

function formatLogLine(event: string, fields: UnknownRecord): string {
  return `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields })}\n`;
}

export function log(event: string, fields: UnknownRecord = {}): void {
  const line = formatLogLine(event, fields);
  if (audit !== undefined) {
    if (audit.file.suspended) {
      process.stderr.write(line);
      return;
    }
    if (!audit.file.write(line)) {
      audit.lost = Math.min(Number.MAX_SAFE_INTEGER, audit.lost + 1);
    } else if (audit.lost > 0) {
      const overflowLine = formatLogLine("log_overflow", {
        result: "metadata_lost",
        lostEvents: audit.lost,
      });
      if (audit.file.write(overflowLine)) {
        audit.lost = 0;
      }
    }
    return;
  }
  if (logSink.kind === "backpressured") {
    logSink = { kind: "backpressured", lost: Math.min(Number.MAX_SAFE_INTEGER, logSink.lost + 1) };
    return;
  }
  const writable = process.stdout.write(line);
  if (!writable) {
    logSink = { kind: "backpressured", lost: 0 };
    process.stdout.once("drain", () => {
      if (logSink.kind !== "backpressured") {
        return;
      }
      const lost = logSink.lost;
      logSink = { kind: "writable" };
      if (lost > 0) {
        log("log_overflow", { result: "metadata_lost", lostEvents: lost });
      }
    });
  }
}
