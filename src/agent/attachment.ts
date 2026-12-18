import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../shared/unknown.ts";
import { attachmentSchema, type Attachment, type ProcessIdentity } from "./contracts.ts";
import type { ManagedHost } from "./host.ts";
import { alive, ownIdentity, published } from "./process.ts";
import { read, write } from "./storage.ts";
import { OwnershipLock } from "./ownership-lock.ts";

export interface AttachmentBinding {
  readonly context: ExtensionContext;
  readonly agentDir: string;
  readonly owner: string;
  readonly base: string;
  readonly host: ManagedHost | undefined;
}
export type AttachmentState =
  | { readonly kind: "detached" }
  | { readonly kind: "deferred"; readonly binding: AttachmentBinding }
  | { readonly kind: "waiting"; readonly binding: AttachmentBinding }
  | {
      readonly kind: "attaching" | "attached" | "failed";
      readonly binding: AttachmentBinding;
      readonly generation: string;
    };

export function releasesAttachment(state: AttachmentState, attachment: Attachment): boolean {
  switch (state.kind) {
    case "detached":
      return false;
    case "deferred":
    case "waiting":
      // An unready replacement can release the launcher's existing generation on quit.
      return (
        state.binding.host !== undefined &&
        attachment.attached &&
        attachment.pid === state.binding.host.owner.pid
      );
    case "attaching":
    case "attached":
    case "failed":
      return attachment.generation === state.generation;
  }
}

export interface RetainedOwner {
  readonly runtime: string;
  readonly base: string;
  readonly owner: string;
  readonly ownerPid: number | undefined;
  readonly generation: string;
}

const RETAINED_OWNERS_KEY = Symbol.for("@fitchmultz/pi-subagents/retained-owners");

function isRetainedOwner(value: unknown): value is RetainedOwner {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const base: unknown = Reflect.get(value, "base");
  const owner: unknown = Reflect.get(value, "owner");
  const ownerPid: unknown = Reflect.get(value, "ownerPid");
  const generation: unknown = Reflect.get(value, "generation");
  return (
    typeof Reflect.get(value, "runtime") === "string" &&
    typeof base === "string" &&
    typeof owner === "string" &&
    (ownerPid === undefined || typeof ownerPid === "number") &&
    typeof generation === "string"
  );
}

function isStringMap<T>(
  value: unknown,
  matches: (item: unknown) => item is T,
): value is Map<string, T> {
  if (!(value instanceof Map)) {
    return false;
  }
  const entries: Map<unknown, unknown> = value;
  return [...entries].every(([key, item]) => typeof key === "string" && matches(item));
}

function processMap<T>(key: symbol, matches: (item: unknown) => item is T): Map<string, T> {
  const host: Record<symbol, unknown> = globalThis;
  const existing = host[key];
  if (isStringMap(existing, matches)) {
    return existing;
  }
  const map = new Map<string, T>();
  host[key] = map;
  return map;
}

function retainedOwners(): Map<string, RetainedOwner> {
  return processMap(RETAINED_OWNERS_KEY, isRetainedOwner);
}

function updateOwnedAttachment(
  base: string,
  matches: (attachment: Attachment) => boolean,
  next: (attachment: Attachment) => Attachment,
): Attachment | undefined {
  const attachmentFile = path.join(base, "attachment.json");
  if (read(attachmentFile, attachmentSchema) === undefined) {
    return undefined;
  }
  const lock = new OwnershipLock(base);
  try {
    const current = read(attachmentFile, attachmentSchema);
    if (current === undefined || !matches(current)) {
      return undefined;
    }
    const updated = next(current);
    write(attachmentFile, updated);
    return updated;
  } finally {
    lock.close();
  }
}

/** Detach session ownership across `/new`, `/resume`, or `/fork` while keeping children running. */
export function detachAttachment(options: {
  readonly runtime: string;
  readonly base: string;
  readonly owner: string;
  readonly ownerPid?: number | undefined;
  readonly matches: (attachment: Attachment) => boolean;
}): boolean {
  const updated = updateOwnedAttachment(options.base, options.matches, (current) => ({
    ...ownIdentity(options.ownerPid),
    generation: current.generation,
    attached: false,
    retainsChildren: true,
    ...(current.lifetime !== undefined ? { lifetime: current.lifetime } : {}),
  }));
  if (updated !== undefined) {
    retainedOwners().set(path.resolve(options.base), {
      base: options.base,
      runtime: options.runtime,
      owner: options.owner,
      ownerPid: options.ownerPid,
      generation: updated.generation,
    });
  }
  return updated !== undefined;
}

/** Retire ownership before stopping children on quit. */
export function retireAttachment(options: {
  readonly base: string;
  readonly ownerPid?: number | undefined;
  readonly matches: (attachment: Attachment) => boolean;
}): boolean {
  const retired = updateOwnedAttachment(options.base, options.matches, (current) => ({
    ...ownIdentity(options.ownerPid),
    generation: current.generation,
    attached: false,
  }));
  return retired !== undefined;
}

interface AttachmentHandoff {
  readonly key: string;
  readonly fileless: boolean;
}

type FilelessHandoffState =
  | { readonly kind: "single"; readonly runtime: string }
  | { readonly kind: "ambiguous"; readonly remaining: number };

const FILELESS_HANDOFFS_KEY = Symbol.for("@fitchmultz/pi-subagents/fileless-handoffs");

function isFilelessHandoffState(value: unknown): value is FilelessHandoffState {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === "single") {
    return typeof value.runtime === "string";
  }
  return (
    value.kind === "ambiguous" &&
    typeof value.remaining === "number" &&
    Number.isInteger(value.remaining) &&
    value.remaining > 0
  );
}

function filelessHandoffs(): Map<string, FilelessHandoffState> {
  return processMap(FILELESS_HANDOFFS_KEY, isFilelessHandoffState);
}

// Pi replaces the extension instance on a switch. Both events identify the same
// source/destination pair when a journal exists; an independent startup never
// claims the handoff.
export function attachmentHandoff({
  ownerPid,
  owner,
  reason,
  previous,
  next,
}: {
  readonly ownerPid: number | undefined;
  readonly owner: string;
  readonly reason: string;
  readonly previous: string | undefined;
  readonly next: string | undefined;
}): AttachmentHandoff | undefined {
  if (reason === "startup" || reason === "quit") {
    return undefined;
  }
  if (reason === "reload") {
    const current = previous ?? next ?? owner;
    return { key: JSON.stringify([ownerPid ?? process.pid, reason, current]), fileless: false };
  }
  return {
    key: JSON.stringify([ownerPid ?? process.pid, reason, previous, next]),
    fileless: previous === undefined && next === undefined,
  };
}

export function beginRetainedHandoff(
  runtime: string,
  handoff: AttachmentHandoff | undefined,
): void {
  if (handoff === undefined) {
    return;
  }
  if (!handoff.fileless) {
    transferRetainedOwners(runtime, handoff.key);
    return;
  }
  const handoffs = filelessHandoffs();
  const pending = handoffs.get(handoff.key);
  // The SDK provides no IDs to match overlapping fileless switches to their replacements.
  if (pending === undefined) {
    handoffs.set(handoff.key, { kind: "single", runtime });
  } else if (pending.kind === "single") {
    handoffs.set(handoff.key, { kind: "ambiguous", remaining: 2 });
  } else {
    handoffs.set(handoff.key, { kind: "ambiguous", remaining: pending.remaining + 1 });
  }
}

export function claimRetainedHandoff(
  handoff: AttachmentHandoff | undefined,
  runtime: string,
): void {
  if (handoff === undefined) {
    return;
  }
  if (!handoff.fileless) {
    transferRetainedOwners(handoff.key, runtime);
    return;
  }
  const handoffs = filelessHandoffs();
  const pending = handoffs.get(handoff.key);
  if (pending === undefined) {
    return;
  }
  if (pending.kind === "single") {
    handoffs.delete(handoff.key);
    transferRetainedOwners(pending.runtime, runtime);
  } else if (pending.remaining <= 1) {
    handoffs.delete(handoff.key);
  } else {
    handoffs.set(handoff.key, { kind: "ambiguous", remaining: pending.remaining - 1 });
  }
}

function transferRetainedOwners(from: string, to: string): void {
  const owners = retainedOwners();
  for (const [key, entry] of owners) {
    if (entry.runtime === from) {
      owners.set(key, { ...entry, runtime: to });
    }
  }
}

export function retainedForRuntime(runtime: string): RetainedOwner[] {
  return [...retainedOwners().values()].filter((entry) => entry.runtime === runtime);
}

export function forgetRetainedOwner(entry: RetainedOwner): void {
  const owners = retainedOwners();
  const key = path.resolve(entry.base);
  if (owners.get(key) === entry) {
    owners.delete(key);
  }
}

function assertAttachmentOwner(file: string, identity: Omit<ProcessIdentity, "token">): void {
  const previous = published(file, read(file, attachmentSchema));
  if (
    previous?.attached === true &&
    (previous.pid !== identity.pid || previous.identity !== identity.identity) &&
    alive(previous)
  ) {
    throw new Error("Another live main is attached to this session; this main did not attach.");
  }
}

/** Run a synchronous operation only while no other live main owns this attachment. */
export function withAttachmentOwner(
  base: string,
  identity: Omit<ProcessIdentity, "token">,
  operation: () => void,
): void {
  const lock = new OwnershipLock(base);
  try {
    assertAttachmentOwner(path.join(base, "attachment.json"), identity);
    operation();
  } finally {
    lock.close();
  }
}

/** Refuse a foreign live main before publishing this attachment's generation. */
export function publishAttachment(
  base: string,
  identity: Omit<ProcessIdentity, "token">,
  generation: string,
  managed: boolean,
): void {
  const lock = new OwnershipLock(base);
  try {
    const file = path.join(base, "attachment.json");
    assertAttachmentOwner(file, identity);
    write(file, {
      ...identity,
      generation,
      attached: true,
      ...(!managed && { lifetime: localLifetime() }),
    });
    retainedOwners().delete(path.resolve(base));
  } finally {
    lock.close();
  }
}

const LIFETIME_KEY = Symbol.for("@fitchmultz/pi-subagents/attachment-lifetime");

/** Reload changes the attachment generation but keeps the same process lifetime. */
function localLifetime(): string {
  const host: Record<symbol, unknown> = globalThis;
  const lifetime = host[LIFETIME_KEY];
  if (typeof lifetime === "string") {
    return lifetime;
  }
  const token = randomUUID();
  host[LIFETIME_KEY] = token;
  return token;
}
