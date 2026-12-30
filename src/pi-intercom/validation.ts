import {
  MAX_WORKING_ON_LENGTH,
  optionalLabel,
  safeLabel,
  safeText,
  type SafeLabel,
} from "../shared/intercom-text.ts";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";

export {
  isRecord,
  isUnknownArray,
  MAX_WORKING_ON_LENGTH,
  optionalLabel,
  safeLabel,
  safeText,
  type SafeLabel,
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    // Do not inspect arbitrary thrown objects: they can contain private state.
    return Object.prototype.toString.call(error);
  }
  return String(error);
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

export const MAX_TURN_ERROR_LENGTH = 256;

/** Replace C0/C1 controls with spaces and trim into a protocol-safe single-line label. */
export function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim();
  return normalized === "" ? undefined : normalized;
}

/** Bare device alias or mailbox name, never a qualified address or SSH option. */
export function isAddressName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(value);
}

export function optionalProjectId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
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
  return isRecord(value) && safeLabel(value["entryId"]) && validTurnError(value["error"]);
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
