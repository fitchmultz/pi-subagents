import { hash } from "node:crypto";
import { MAX_FRAME_SIZE_BYTES } from "./broker/framing.ts";
import { isRecord, isUnknownArray, optionalProjectId } from "./validation.ts";

/** Equality keys only. Never publish origin URLs, request text or candidate paths. */
export interface LeadSignals {
  readonly repo?: string | undefined;
  readonly refs: readonly string[];
  /** Leading branch or claim tokens need an explicit reference from the other main. */
  readonly hints?: readonly string[] | undefined;
  readonly dependencies: readonly string[];
}

export function equalLeadLists(left: readonly string[], right: readonly string[]): boolean {
  return (
    left === right || (left.length === right.length && left.every((value, i) => value === right[i]))
  );
}

export function equalLeadSignals(a: LeadSignals | undefined, b: LeadSignals | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.repo === b.repo &&
      equalLeadLists(a.refs, b.refs) &&
      equalLeadLists(a.dependencies, b.dependencies) &&
      equalLeadLists(a.hints ?? [], b.hints ?? []))
  );
}

export const LEAD_REFRESH_MS = 30_000;

// SHA-256 hex, two JSON quotes and an array separator. The first item has no comma.
const ITEM_BYTES = 64 + 2 + 1;

/** Trim only overflowing inventories, retaining repository identity and compact clues. */
export function fitLeadSignals(signals: LeadSignals, frameBytes: number): LeadSignals | undefined {
  let excess = frameBytes - MAX_FRAME_SIZE_BYTES;
  if (excess <= 0) {
    return signals;
  }
  const bounded = { ...signals };
  const fields = ["refs", "dependencies", "hints"] as const;
  const largestFirst = fields.toSorted(
    (a, b) => (signals[b]?.length ?? 0) - (signals[a]?.length ?? 0),
  );
  for (const field of largestFirst) {
    const items = signals[field];
    if (!items || items.length === 0) {
      continue;
    }
    const drop = Math.min(items.length, Math.ceil(excess / ITEM_BYTES));
    bounded[field] = items.slice(0, items.length - drop);
    excess -= drop * ITEM_BYTES - (drop === items.length ? 1 : 0);
    if (excess <= 0) {
      return bounded;
    }
  }
  return;
}

function key(value: string): string {
  return hash("sha256", value, "hex");
}

function repository(host: string, path: string): string | undefined {
  const slug = path.replace(/^\/+|\/+$/gu, "").replace(/\.git$/u, "");
  if (host === "" || slug === "") {
    return;
  }
  return key(`${host}/${host === "github.com" ? slug.toLowerCase() : slug}`);
}

const SCP_ORIGIN = /^(?:([^/@:]+)@)?([\w.-]+):((?!\/\/)[^:].*)$/u;

function originAddress(origin: string): string {
  const raw = origin.trim();
  if (!/^[\w.+-]+::/u.test(raw)) {
    return raw;
  }
  return (
    /^(?:[\w.+-]+::)(?:.*::)?((?:https?|ssh|git):\/\/.+)$/iu.exec(raw)?.[1] ??
    raw.slice(raw.lastIndexOf("::") + 2)
  );
}

function parseOriginKey(address: string, configured: boolean): string | undefined {
  // Git's scp-like syntax and transport URLs identify the same hosted repository.
  const scp = /^[A-Za-z]:[\\/]/u.test(address) ? null : SCP_ORIGIN.exec(address);
  if (scp?.[2] !== undefined && scp[3] !== undefined) {
    // Have Git expand undotted, userless SCP aliases before choosing an identity.
    if (configured && scp[1] === undefined && !scp[2].includes(".")) {
      return;
    }
    return repository(sshHost(scp[2]), scp[3]);
  }
  return transportOriginKey(address);
}

export function originKey(origin: string): string | undefined {
  return parseOriginKey(originAddress(origin), false);
}

export function configuredOriginKey(origin: string): string | undefined {
  return parseOriginKey(originAddress(origin), true);
}

function transportOriginKey(address: string): string | undefined {
  const url = URL.parse(address);
  if (!url || !["https:", "http:", "ssh:", "git:"].includes(url.protocol)) {
    return;
  }
  // Unlike HTTP(S), the URL parser doesn't remove default ports for SSH or Git.
  const standardPort =
    (url.protocol === "ssh:" && url.port === "22") ||
    (url.protocol === "git:" && url.port === "9418");
  const host = standardPort ? url.hostname : url.host;
  return repository(url.protocol === "ssh:" ? sshHost(host) : host.toLowerCase(), url.pathname);
}

function sshHost(host: string): string {
  const lower = host.toLowerCase();
  // GitHub also serves SSH on its dedicated port 443 endpoint.
  return lower === "ssh.github.com:443" || /^github\.com-[a-z0-9_-]+$/u.test(lower)
    ? "github.com"
    : lower;
}

/** A technical term can have the same spelling as a ticket. Require work context. */
function ticketContext(before: string, after: string, presence: boolean): boolean {
  if (/\b(?:issues?|tasks?|ticket|story|work item)(?:\/|:?\s+)[`[]?$/iu.test(before)) {
    return true;
  }
  if (presence && /(?:^|\n)\s*$/u.test(before)) {
    return after.startsWith(":");
  }
  const verb = /\b(?:fix|implement|continue|review|resolve|ship|work on)\s+`?$/iu.test(before);
  const delimited = /^(?:$|[\].,:;!?`])/u.test(after);
  return verb ? delimited || /^\s/u.test(after) : delimited && /^\s*\[?$/u.test(before);
}

function ticketReferences(text: string, presence: boolean) {
  const refs = new Set<string>();
  const hints = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]+-[1-9]\d*\b/gu)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (ticketContext(before, after, presence)) {
      refs.add(key(match[0]));
    } else if (presence && /(?:^|\n)(?:[\w.-]+\/)*$/u.test(before)) {
      hints.add(key(match[0]));
    }
  }
  return { refs, hints };
}

export function workReferences(text: string, presence = false): LeadSignals {
  const { refs, hints } = ticketReferences(text, presence);
  const dependencies = new Set<string>();
  // Do not infer dependencies from bare path-shaped tokens such as src/client.
  for (const match of text.matchAll(
    /(?:\bgithub\.com\/|\b(?:depends on|dependency:|repo(?:sitory)?:?)\s+`?(?:github\.com\/)?|(?<![\w./-])(?=[\w.-]+\/[\w.-]+#\d+))([\w.-]+\/[\w.-]+)(?:(?:#|\/(?:issues|pull)\/)(\d+))?/giu,
  )) {
    const repo = repository("github.com", match[1]?.replace(/\.$/u, "") ?? "");
    if (repo === undefined) {
      continue;
    }
    if (match[2] === undefined) {
      dependencies.add(repo);
    } else {
      refs.add(key(`${repo}#${match[2]}`));
    }
  }
  return {
    refs: [...refs],
    hints: hints.size > 0 ? [...hints] : undefined,
    dependencies: [...dependencies],
  };
}

function fingerprints(value: unknown): boolean {
  return (
    isUnknownArray(value) && value.every((ref) => typeof ref === "string" && optionalProjectId(ref))
  );
}

export function isLeadSignals(value: unknown): value is LeadSignals {
  return (
    isRecord(value) &&
    optionalProjectId(value["repo"]) &&
    fingerprints(value["refs"]) &&
    (value["hints"] === undefined || fingerprints(value["hints"])) &&
    fingerprints(value["dependencies"])
  );
}

function sharedReference(a: LeadSignals, b: LeadSignals): boolean {
  if (a.refs.length === 0 && b.refs.length === 0) {
    return false;
  }
  const left = new Set(a.refs);
  const right = new Set(b.refs);
  return (
    !left.isDisjointFrom(right) ||
    a.hints?.some((hint) => right.has(hint)) === true ||
    b.hints?.some((hint) => left.has(hint)) === true
  );
}

export function overlap(a: LeadSignals, b: LeadSignals): string | undefined {
  if (a.repo !== undefined && a.repo === b.repo) {
    return "same repository";
  }
  if (
    (a.repo !== undefined && b.dependencies.includes(a.repo)) ||
    (b.repo !== undefined && a.dependencies.includes(b.repo))
  ) {
    return "repository reference";
  }
  return sharedReference(a, b) ? "shared work reference" : undefined;
}
