import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import type { RosterVersion, SessionListRow } from "../types.ts";
import { errorMessage } from "../../shared/unknown.ts";
import type { RosterRecovery } from "../roster.ts";

export function writableSocket(socket: Socket): boolean {
  return !socket.destroyed && socket.writable && !socket.writableEnded;
}

export function reachable<T extends { readonly socket?: Socket | undefined }>(
  target?: T,
): target is T & { readonly socket: Socket } {
  const socket = target?.socket;
  return socket !== undefined && writableSocket(socket);
}

export const MAX_FRAME_SIZE_BYTES = 1024 * 1024;

export function intercomMessageSizeBytes(msg: unknown): number {
  return Buffer.byteLength(JSON.stringify(msg), "utf-8");
}

/** Validate every row before the first write. Reuse the sized JSON verbatim. */
export function sessionListFrames(
  requestId: string,
  infos: readonly SessionListRow[],
  stream: boolean,
  siblingRevision?: string,
  discovery?: {
    readonly generation?: string;
    readonly revision?: number;
    readonly recovery?: RosterRecovery | undefined;
    readonly roster?: RosterVersion | undefined;
  },
): string[] {
  if (!stream) {
    return [boundedJson({ type: "sessions", requestId, sessions: infos })];
  }
  const frames: string[] = [];
  const prefix = `{"type":"sessions","requestId":${JSON.stringify(requestId)},"more":true,"sessions":[`;
  const overhead = Buffer.byteLength(prefix) + 2;
  const batch: string[] = [];
  let bytes = overhead;
  for (const info of infos) {
    const row = JSON.stringify(info);
    const size = Buffer.byteLength(row);
    if (batch.length > 0 && bytes + 1 + size > MAX_FRAME_SIZE_BYTES) {
      frames.push(`${prefix}${batch.join(",")}]}`);
      batch.length = 0;
      bytes = overhead;
    }
    bytes += size + (batch.length > 0 ? 1 : 0);
    const error = frameSizeError(bytes);
    if (error) {
      throw error;
    }
    batch.push(row);
  }
  if (batch.length > 0) {
    frames.push(`${prefix}${batch.join(",")}]}`);
  }
  frames.push(
    boundedJson({
      type: "sessions",
      requestId,
      more: false,
      sessions: [],
      siblingRevision,
      ...discovery,
    }),
  );
  return frames;
}

export function validateIntercomMessageSize(msg: unknown): Error | null {
  return frameSizeError(intercomMessageSizeBytes(msg));
}

function boundedJson(message: unknown): string {
  const { json, size } = serializeFrame(message);
  const error = frameSizeError(size);
  if (error !== null) {
    throw error;
  }
  return json;
}

export function frameSizeError(size: number, limit = MAX_FRAME_SIZE_BYTES): Error | null {
  return size > limit
    ? new Error(`Intercom message too large (${size} bytes; max ${limit})`)
    : null;
}

/**
 * Write a length-prefixed message to a socket.
 * Format: 4-byte big-endian length + JSON payload
 */
export function writeMessage(socket: Socket, msg: unknown): void {
  writeFrame(socket, JSON.stringify(msg));
}

/** Write serialized JSON; false means Node accepted it but the caller should wait for drain. */
export function writeFrame(
  socket: Writable,
  frame: string | SerializedFrame,
  limit?: number,
): boolean {
  return socket.write(encodeFrame(frame, limit));
}

interface SerializedFrame {
  readonly json: string;
  readonly size: number;
}

function measureFrame(json: string): SerializedFrame {
  return { json, size: Buffer.byteLength(json, "utf-8") };
}

/** Keep the sized payload when the caller may need to choose an overflow response. */
export function serializeFrame(message: unknown): SerializedFrame {
  return measureFrame(JSON.stringify(message));
}

export function encodeFrame(
  serialized: string | SerializedFrame,
  limit = MAX_FRAME_SIZE_BYTES,
): Buffer {
  const json = typeof serialized === "string" ? serialized : serialized.json;
  const size = typeof serialized === "string" ? Buffer.byteLength(json, "utf-8") : serialized.size;
  const error = frameSizeError(size, limit);
  if (error) {
    throw error;
  }
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32BE(size, 0);
  frame.write(json, 4, size, "utf-8");
  return frame;
}

/** Retain fragments until a header or payload is complete; copy each fragmented value once. */
class MessageBuffer {
  private chunks: Buffer[] = [];
  private index = 0;
  length = 0;

  append(data: Buffer): void {
    if (data.length > 0) {
      this.chunks.push(data);
      this.length += data.length;
    }
  }

  clear(): void {
    this.chunks = [];
    this.index = 0;
    this.length = 0;
  }

  read(size: number): Buffer {
    const first = this.chunks[this.index];
    if (size === 0) {
      return Buffer.alloc(0);
    }
    if (first === undefined) {
      throw new Error("Frame reader has no buffered chunk for a non-empty read.");
    }
    const result = first.length >= size ? first.subarray(0, size) : Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const chunk = this.chunks[this.index];
      if (chunk === undefined) {
        throw new Error("Frame reader ran out of buffered chunks mid-read.");
      }
      const count = Math.min(chunk.length, size - written);
      if (first.length < size) {
        chunk.copy(result, written, 0, count);
      }
      written += count;
      this.length -= count;
      if (count === chunk.length) {
        this.index++;
      } else {
        this.chunks[this.index] = chunk.subarray(count);
      }
    }
    if (this.index === this.chunks.length) {
      this.clear();
    } else if (this.index * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.index);
      this.index = 0;
    }
    return result;
  }
}

type FrameState =
  | { readonly kind: "header" }
  | { readonly kind: "payload"; readonly length: number }
  | { readonly kind: "failed" };
type MessageReader = ((data: Buffer) => void) & { readonly finish: () => void };

/**
 * Create a message reader that handles partial reads.
 * Calls onMessage for each complete message received.
 * Protocol or handler errors end reading. Call finish at the input boundary to report truncation.
 */
export function createMessageReader(
  onMessage: (msg: unknown) => void,
  onError: (error: Readonly<Error>) => void,
  limit = MAX_FRAME_SIZE_BYTES,
  paused?: () => boolean,
): MessageReader {
  const buffer = new MessageBuffer();
  let state: FrameState = { kind: "header" };
  const fail = (error: Readonly<Error>) => {
    state = { kind: "failed" };
    buffer.clear();
    onError(error);
  };

  function read(data: Buffer): void {
    if (state.kind === "failed") {
      return;
    }
    buffer.append(data);

    while (buffer.length >= (state.kind === "payload" ? state.length : 4)) {
      if (paused?.() === true) {
        return;
      }
      if (state.kind === "header") {
        const length = buffer.read(4).readUInt32BE(0);
        if (length > limit) {
          fail(new Error(`Intercom frame too large (${length} bytes; max ${limit})`));
          return;
        }
        state = { kind: "payload", length };
        continue;
      }

      const payload = buffer.read(state.length);
      state = { kind: "header" };

      let msg: unknown;
      try {
        msg = JSON.parse(payload.toString("utf-8"));
      } catch (error) {
        const message = errorMessage(error);
        fail(new Error(`Failed to parse intercom message: ${message}`, { cause: error }));
        return;
      }

      try {
        onMessage(msg);
      } catch (error) {
        const message = errorMessage(error);
        fail(new Error(`Failed to handle intercom message: ${message}`, { cause: error }));
        return;
      }
    }
  }
  return Object.assign(read, {
    finish() {
      if (state.kind !== "failed" && (state.kind === "payload" || buffer.length > 0)) {
        fail(new Error("Truncated intercom frame"));
      }
    },
  });
}
