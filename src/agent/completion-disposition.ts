import type { RunStatus } from "./run-state.ts";

export type CompletionDisposition = Exclude<RunStatus, "running">;

export function completionDisposition(value: unknown): CompletionDisposition | undefined {
  return value === "completed" ||
    value === "failed" ||
    value === "stopped" ||
    value === "interrupted"
    ? value
    : undefined;
}
