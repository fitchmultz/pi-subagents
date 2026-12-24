import { hash } from "node:crypto";
import { isRecord, isUnknownArray, optionalProjectId } from "./validation.ts";

/** Equality keys only. Never publish origin URLs, request text or candidate paths. */
export interface LeadSignals {
  readonly repo?: string | undefined;
  readonly refs: readonly string[];
  /** Leading branch or claim tokens need an explicit reference from the other main. */
  readonly hints?: readonly string[] | undefined;
  readonly dependencies: readonly string[];
}

export const LEAD_REFRESH_MS = 30_000;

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

export function originKey(origin: string): string | undefined {
  // Git's scp-like syntax and transport URLs identify the same hosted repository.
  const scp = /^(?:[^/@:]+@)?([\w.-]+):([^/].*)$/u.exec(origin);
  if (scp?.[1] !== undefined && scp[2] !== undefined && !/^[A-Za-z]:\\/u.test(origin)) {
    return repository(scp[1].toLowerCase(), scp[2]);
  }
  const url = URL.parse(origin);
  return url && ["https:", "http:", "ssh:", "git:"].includes(url.protocol)
    ? repository(url.host.toLowerCase(), url.pathname)
    : undefined;
}

/** A technical term can have the same spelling as a ticket. Require work context. */
function ticketContext(before: string, after: string, presence: boolean): boolean {
  if (/\b(?:issues?|tasks?|ticket|story|work item)(?:\/|:?\s+)[`[]?$/iu.test(before)) {
    return true;
  }
  if (presence && /(?:^|\n)\s*$/u.test(before)) {
    return after.startsWith(":");
  }
  return (
    (/\b(?:fix|implement|continue|review|resolve|ship|work on)\s+`?$/iu.test(before) ||
      /^\s*\[?$/u.test(before)) &&
    /^(?:$|[\].,:;!?`])/u.test(after)
  );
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
    /(?:\bgithub\.com\/|\b(?:depends on|dependency:|repo(?:sitory)?:?)\s+`?|(?<![\w./-])(?=[\w.-]+\/[\w.-]+#\d+))([\w.-]+\/[\w.-]+)(?:(?:#|\/(?:issues|pull)\/)(\d+))?/giu,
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
    optionalProjectId(value.repo) &&
    fingerprints(value.refs) &&
    (value.hints === undefined || fingerprints(value.hints)) &&
    fingerprints(value.dependencies)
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
  const shared =
    a.refs.some((ref) => b.refs.includes(ref) || b.hints?.includes(ref) === true) ||
    b.refs.some((ref) => a.hints?.includes(ref) === true);
  return shared ? "shared work reference" : undefined;
}
