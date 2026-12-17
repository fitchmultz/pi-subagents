/** JSON objects are untrusted at the broker and journal boundaries. */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error === null) {
    return "null";
  }
  switch (typeof error) {
    case "string":
      return error;
    case "undefined":
      return "undefined";
    case "boolean":
    case "number":
    case "bigint":
    case "symbol":
      return String(error);
    case "object":
    case "function":
      // Do not inspect arbitrary thrown objects: they can contain private state.
      return Object.prototype.toString.call(error);
    default:
      return "Unknown error";
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

// Protocol text permits line feeds and tabs, but rejects other C0/C1 controls.
const UNSAFE_TEXT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// Protocol labels are single-line fields and reject every C0/C1 control.
const UNSAFE_LABEL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
export const MAX_TURN_ERROR_LENGTH = 256;
export const MAX_WORKING_ON_LENGTH = 256;

export function safeText(value: unknown): value is string {
  return typeof value === "string" && !UNSAFE_TEXT_CONTROLS.test(value);
}

// A rejected label can still be a string. Narrow only to validated protocol labels.
declare const label: unique symbol;
export type SafeLabel = string & { readonly [label]: true };

export function safeLabel(value: unknown): value is SafeLabel {
  return typeof value === "string" && value.length > 0 && !UNSAFE_LABEL_CONTROLS.test(value);
}

/** Bare device alias or mailbox name, never a qualified address or SSH option. */
export function isAddressName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(value);
}

export function optionalProjectId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}

export function optionalLabel(value: unknown): boolean {
  return value === undefined || safeLabel(value);
}

export function validTurnError(value: unknown): value is string {
  return safeLabel(value) && value.length <= MAX_TURN_ERROR_LENGTH;
}

export function optionalTurnError(value: unknown): boolean {
  return value === undefined || validTurnError(value);
}

export function validWorkingOn(value: unknown): value is string {
  return safeLabel(value) && value.length <= MAX_WORKING_ON_LENGTH;
}

export function optionalWorkingOn(value: unknown): boolean {
  return value === undefined || validWorkingOn(value);
}

export function isLatestTurnError(
  value: unknown,
): value is { readonly entryId: string; readonly error: string } {
  return isRecord(value) && safeLabel(value.entryId) && validTurnError(value.error);
}

export function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function optionalFiniteNumber(value: unknown): boolean {
  return value === undefined || finiteNumber(value);
}
