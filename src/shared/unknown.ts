/** JSON and caught failures cross the process/filesystem boundary as unknown values. */
export type UnknownRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function recordAt(value: unknown, key: string | number): UnknownRecord | undefined {
  let child: unknown;
  if (isRecord(value) && Object.hasOwn(value, key)) {
    child = value[key];
  } else if (isUnknownArray(value) && typeof key === "number" && Object.hasOwn(value, key)) {
    child = value[key];
  }
  return isRecord(child) ? child : undefined;
}

const DIAGNOSTIC_ERROR_KEYS = ["name", "message", "code", "errno", "syscall", "path"] as const;

function diagnosticRecord(error: UnknownRecord): string | undefined {
  const fields: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const key of DIAGNOSTIC_ERROR_KEYS) {
    const value = error[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      fields[key] = value;
      count += 1;
    }
  }
  return count > 0 ? JSON.stringify(fields) : undefined;
}

export function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) {
      return error.message;
    }
    if (typeof error === "string") {
      return error;
    }
    if (error === undefined) {
      return "undefined";
    }
    if (error === null) {
      return "null";
    }
    if (
      typeof error === "number" ||
      typeof error === "boolean" ||
      typeof error === "bigint" ||
      typeof error === "symbol"
    ) {
      return String(error);
    }
    if (isRecord(error)) {
      return diagnosticRecord(error) ?? "Unserializable failure";
    }
    return "Unserializable failure";
  } catch {
    return "Unserializable failure";
  }
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error["code"] === code;
}

/** Retain native error names without letting a broken stringifier replace the caught failure. */
export function errorDescription(error: unknown): string {
  try {
    return error instanceof Error ? error.toString() : errorMessage(error);
  } catch {
    return errorMessage(error);
  }
}
