import * as fs from "node:fs";
import { scanRangeFromTail } from "../harness/delivery.ts";
import type { ExternalPeer } from "../harness/peer.ts";
import { normalizeLine } from "../message-format.ts";
import { isRecord } from "../validation.ts";

interface Title {
  readonly custom: boolean;
  readonly text: string;
}

interface Cursor {
  readonly path: string;
  readonly stat: fs.Stats;
  readonly trailing: Buffer;
  readonly title: Title | undefined;
}

// Retiring a peer also releases its transcript cursor.
const cursors = new WeakMap<ExternalPeer, Cursor>();

function parseTitle(line: string): Title | undefined {
  if (!line.includes("-title")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || (parsed["type"] !== "custom-title" && parsed["type"] !== "ai-title")) {
    return undefined;
  }
  const custom = parsed["type"] === "custom-title";
  const value = custom ? parsed["customTitle"] : parsed["aiTitle"];
  const text = typeof value === "string" ? normalizeLine(value) : undefined;
  return text === undefined ? undefined : { custom, text };
}

function sameTranscript(previous: Cursor, path: string, stat: fs.Stats): boolean {
  return (
    previous.path === path &&
    previous.stat.dev === stat.dev &&
    previous.stat.ino === stat.ino &&
    previous.stat.size <= stat.size &&
    (previous.stat.size !== stat.size || previous.stat.mtimeMs === stat.mtimeMs)
  );
}

/** Scan a single open file snapshot, newest first. A custom title outranks every AI title. */
function scan(fd: number, path: string, previous: Cursor | undefined): Cursor {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) {
    throw new Error("Claude transcript is not a regular file.");
  }
  const prior = previous && sameTranscript(previous, path, stat) ? previous : undefined;
  if (prior?.stat.size === stat.size) {
    return prior;
  }
  let title = prior?.title;
  let sawAI = false;
  const trailing = scanRangeFromTail(
    { fd, start: prior?.stat.size ?? 0, end: stat.size, prefix: prior?.trailing },
    (line) => {
      const candidate = parseTitle(line);
      if (candidate?.custom === true) {
        title = candidate;
        return true;
      }
      if (!sawAI && candidate && title?.custom !== true) {
        title = candidate;
        sawAI = true;
      }
      return false;
    },
  );
  return { path, stat, trailing, title };
}

export function readClaudeTranscriptTitle(
  peer: ExternalPeer,
  path: string | undefined,
): string | undefined {
  if (path === undefined || path === "") {
    return undefined;
  }
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    cursors.delete(peer);
    return undefined;
  }
  try {
    const cursor = scan(fd, path, cursors.get(peer));
    cursors.set(peer, cursor);
    return cursor.title?.text;
  } catch {
    cursors.delete(peer);
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}
