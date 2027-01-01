import { fitLeadSignals, type LeadSignals } from "../lead-signals.ts";
import { nonNegativeInteger } from "../validation.ts";
import { frameSizeError, MAX_FRAME_SIZE_BYTES, serializeFrame } from "./framing.ts";

type PresenceFrame = ReturnType<typeof serializeFrame>;

export interface PresencePatch {
  readonly messageSlots?: number;
  readonly leadPaths?: readonly string[] | "pending" | null;
  readonly leadSignals?: LeadSignals;
  readonly leadDevices?: readonly string[];
  readonly lastReader?: boolean;
  readonly applicationGuard?: string | null | undefined;
  readonly name?: string | undefined;
  readonly cwd?: string | undefined;
  readonly status?: string | undefined;
  readonly model?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly machineKey?: string | null | undefined;
  readonly repoKey?: string | null | undefined;
  readonly startedAt?: number | undefined;
  readonly lastIntercomActivity?: number | undefined;
  readonly lastTurnError?: string | null | undefined;
  readonly gitRepo?: string | null | undefined;
  readonly gitBranch?: string | null | undefined;
  readonly workingOn?: string | null | undefined;
  readonly workingOnUpdatedAt?: number | null | undefined;
  readonly activeSubagents?: number | null | undefined;
  readonly activeBackgroundJobs?: number | null | undefined;
}

/** The final roster already includes everything written before the fence. */
export class DeferredPresence {
  private pending:
    | { readonly patches: ReadonlyMap<string, unknown>; readonly frame: PresenceFrame }
    | undefined;
  private slots = 0;

  add({ messageSlots, ...metadata }: PresencePatch): void {
    if (messageSlots !== undefined) {
      this.slots += messageSlots;
      // A capacity release is its own update at the broker.
      return;
    }
    const patches = new Map(this.pending?.patches);
    for (const [key, value] of Object.entries(metadata)) {
      if (value !== undefined) {
        patches.set(key, value);
      }
    }
    if (patches.size === 0) {
      return;
    }
    const frame = presenceFrame(Object.fromEntries(patches));
    // Report bad presence to its caller, not later from the winning socket's reader.
    const error = frameSizeError(frame.size);
    if (error) {
      throw error;
    }
    this.pending = { patches, frame };
  }

  flush(write: (frame: PresenceFrame) => void): void {
    const slots = this.slots;
    const frame = this.pending?.frame;
    this.clear();
    if (slots !== 0) {
      write(presenceFrame({ messageSlots: slots }));
    }
    if (frame !== undefined) {
      write(frame);
    }
  }

  clear(): void {
    this.pending = undefined;
    this.slots = 0;
  }
}

export function assertValidCount(field: string, value: unknown): void {
  if (value !== undefined && !nonNegativeInteger(value)) {
    throw new Error(`Invalid ${field}: expected a non-negative safe integer`);
  }
}

/** Keep whole list items and leave room for identity and matching signals. */
function boundedPresenceList(values: readonly string[], budget: number): readonly string[] {
  const fitted: string[] = [];
  let bytes = 2;
  for (const value of values) {
    const next = bytes + Buffer.byteLength(JSON.stringify(value)) + (fitted.length > 0 ? 1 : 0);
    if (next <= budget) {
      fitted.push(value);
      bytes = next;
    }
  }
  return fitted;
}

// Pasted inventories can expand into many fingerprints. Check each publication,
// including the one that replaces pending paths with verified Git paths.
export function presenceFrame(updates: PresencePatch): PresenceFrame {
  const frame = { type: "presence", ...updates };
  if (frame.leadPaths !== undefined && frame.leadPaths !== null && frame.leadPaths !== "pending") {
    frame.leadPaths = boundedPresenceList(frame.leadPaths, MAX_FRAME_SIZE_BYTES / 2);
  }
  if (frame.leadDevices !== undefined) {
    frame.leadDevices = boundedPresenceList(frame.leadDevices, MAX_FRAME_SIZE_BYTES / 8);
  }
  const serialized = serializeFrame(frame);
  if (!frame.leadSignals) {
    return serialized;
  }
  const fitted = fitLeadSignals(frame.leadSignals, serialized.size);
  if (fitted === frame.leadSignals) {
    return serialized;
  }
  if (fitted) {
    frame.leadSignals = fitted;
  } else {
    delete frame.leadSignals;
    delete frame.leadDevices;
  }
  return serializeFrame(frame);
}
