import * as fs from "node:fs";
import {
  buildSessionProjection,
  parseSessionEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { digest, type Source } from "./cases.ts";

export interface Cutoff {
  readonly line?: number | undefined;
  readonly leaf?: string | undefined;
  readonly bytes?: number | undefined;
  readonly sha256?: string | undefined;
}

// An explicit byte cutoff also bounds the physical read, not just the retained prefix.
function readPrefix(fd: number, cut: Cutoff): string {
  if (cut.line === undefined && cut.leaf === undefined) {
    throw new Error("Supply --line or --leaf");
  }
  if (cut.bytes === undefined) {
    return scanLines(fd, cut);
  }

  const prefix = Buffer.alloc(cut.bytes);
  let offset = 0;
  while (offset < prefix.length) {
    const count = fs.readSync(fd, prefix, offset, prefix.length - offset, null);
    if (count === 0) {
      throw new Error("Journal ended before byte cutoff");
    }
    offset += count;
  }
  if (cut.sha256 !== undefined && digest(prefix) !== cut.sha256) {
    throw new Error("Journal cutoff digest mismatch");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(prefix);
}

function lineMatches(cut: Cutoff, bytes: Buffer, start: number, end: number) {
  return parseSessionEntries(bytes.toString("utf8", start, end))[0]?.id === cut.leaf;
}

function scanLines(fd: number, cut: Cutoff) {
  const chunk = 64 * 1024;
  let bytes = Buffer.alloc(chunk);
  let size = 0;
  let start = 0;
  let line = 0;
  while (true) {
    if (size === bytes.length) {
      bytes = Buffer.concat([bytes, Buffer.alloc(size)]);
    }
    let cursor = size;
    const count = fs.readSync(fd, bytes, size, Math.min(chunk, bytes.length - size), null);
    size += count;
    const data = bytes.subarray(0, size);
    while (start < size) {
      const newline = data.indexOf(10, cursor);
      if (newline < 0 && count > 0) {
        break;
      }
      const end = newline < 0 ? size : newline + 1;
      line++;
      if (cut.line === undefined ? lineMatches(cut, data, start, end) : line === cut.line) {
        return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, end));
      }
      start = end;
      cursor = end;
    }
    if (count === 0) {
      throw new Error("Missing cutoff");
    }
  }
}

function anchor(prefix: string) {
  const header = parseSessionEntries(prefix.slice(0, prefix.indexOf("\n")))[0];
  const body = prefix.endsWith("\n") ? prefix.slice(0, -1) : prefix;
  const last = parseSessionEntries(body.slice(body.lastIndexOf("\n") + 1))[0];
  const line = body.split("\n").length;
  if (
    header?.type !== "session" ||
    header.version === undefined ||
    last === undefined ||
    last.type === "session"
  ) {
    throw new Error("Expected a versioned, complete JSONL prefix");
  }
  if (!Number.isFinite(Date.parse(last.timestamp))) {
    throw new Error("Invalid cutoff timestamp");
  }
  return {
    prefix,
    line,
    leaf: last.id,
    sessionId: header.id,
    sessionVersion: header.version,
    timestamp: last.timestamp,
    prefixBytes: Buffer.byteLength(prefix),
    sha256: digest(prefix),
  };
}

function verify(source: Source, cut: Cutoff) {
  if (
    (cut.line !== undefined && source.line !== cut.line) ||
    (cut.leaf !== undefined && source.leaf !== cut.leaf) ||
    (cut.bytes !== undefined && source.prefixBytes !== cut.bytes) ||
    (cut.sha256 !== undefined && source.sha256 !== cut.sha256)
  ) {
    throw new Error("Journal cutoff line, leaf, byte count or digest mismatch");
  }
}

export function readJournal(file: string, cut: Cutoff): Source {
  const fd = fs.openSync(file, "r");
  try {
    const source = anchor(readPrefix(fd, cut));
    verify(source, cut);
    return source;
  } finally {
    fs.closeSync(fd);
  }
}

function branchOf(prefix: string, leaf: string, line: number) {
  const byId = new Map<string, SessionEntry>();
  const entries = parseSessionEntries(prefix);
  if (entries.length !== line) {
    throw new Error("Malformed journal prefix");
  }
  for (const entry of entries.slice(1)) {
    if (
      entry.type === "session" ||
      typeof entry.id !== "string" ||
      byId.has(entry.id) ||
      (entry.parentId !== null && !byId.has(entry.parentId))
    ) {
      throw new Error("Invalid entry or ancestry in journal prefix");
    }
    byId.set(entry.id, entry);
  }
  const branch: SessionEntry[] = [];
  let cursor: string | null = leaf;
  while (cursor !== null) {
    const entry = byId.get(cursor);
    if (!entry) {
      throw new Error("Missing journal leaf");
    }
    branch.push(entry);
    cursor = entry.parentId;
  }
  return branch.reverse();
}

export function journal(
  source: Source,
  dir: string,
  paths: ReadonlyMap<string, string> = new Map(),
): {
  getBranch: () => SessionEntry[];
  getSessionDir: () => string;
  getSessionFile: () => undefined;
  getSessionId: () => string;
  buildSessionProjection: () => ReturnType<typeof buildSessionProjection>;
} {
  const current = anchor(source.prefix);
  verify(current, { ...source, bytes: source.prefixBytes });
  if (
    current.sessionId !== source.sessionId ||
    current.sessionVersion !== source.sessionVersion ||
    current.timestamp !== source.timestamp
  ) {
    throw new Error("Session identity or timestamp mismatch");
  }
  let prefix = source.prefix;
  for (const [oldFile, newFile] of paths) {
    // Completion messages embed another JSON document inside a string.
    const oldPath = JSON.stringify(oldFile);
    const newPath = JSON.stringify(newFile);
    prefix = prefix
      .replaceAll(JSON.stringify(oldPath).slice(1, -1), () => JSON.stringify(newPath).slice(1, -1))
      .replaceAll(oldPath, () => newPath);
  }
  const branch = branchOf(prefix, source.leaf, source.line);
  return {
    getBranch: () => branch,
    getSessionDir: () => fs.realpathSync(dir),
    getSessionFile: () => undefined,
    getSessionId: () => source.sessionId,
    buildSessionProjection: () => buildSessionProjection(branch, source.leaf),
  };
}
