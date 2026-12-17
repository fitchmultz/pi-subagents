import { channel } from "node:diagnostics_channel";

// Process-local measurements only. Never serialize request data into session journals.
const timing = channel("pi-subagents:timing");
type Phase =
  | "prewarm"
  | "ready"
  | "runnerWait"
  | "services"
  | "firstRequest"
  | "diff"
  | "evidence"
  | "inference";

export function recordPhase(phase: Phase, start: number, hit?: boolean): void {
  if (timing.hasSubscribers) {
    timing.publish({
      [`${phase}Ms`]: performance.now() - start,
      ...(hit === undefined ? {} : { prewarmHit: Number(hit) }),
    });
  }
}
