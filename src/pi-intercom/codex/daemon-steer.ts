import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { WakeDeliveryResult } from "../harness/types.ts";
import { errorMessage, isRecord, isUnknownArray } from "../validation.ts";
import { CODEX_INITIALIZE, defaultCodexHome } from "./app-server.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Node's WebSocket constructor doesn't accept a Unix socket path. Upgrade the
// control socket directly, then exchange RFC 6455 text messages on that stream.
function upgrade(socketPath: string, signal: AbortSignal): Promise<Duplex> {
  const key = randomBytes(16).toString("base64");
  const accept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      signal,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
    });
    req.once("error", reject);
    req.once("response", (res) => {
      res.destroy();
      reject(new Error(`Codex control socket returned HTTP ${res.statusCode ?? 0}`));
    });
    req.once("upgrade", (res, socket, head) => {
      // Cover errors before the reader starts and after the final RPC returns.
      socket.on("error", () => undefined);
      if (res.statusCode !== 101 || res.headers["sec-websocket-accept"] !== accept) {
        socket.destroy();
        reject(new Error("Invalid Codex WebSocket handshake"));
        return;
      }
      if (head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });
    req.end();
  });
}

function frameSize(length: number): { indicator: number; header: number } {
  if (length < 126) {
    return { indicator: length, header: 2 };
  }
  return length <= 65535 ? { indicator: 126, header: 4 } : { indicator: 127, header: 10 };
}

function sendFrame(socket: Duplex, opcode: number, payload: Buffer): void {
  const length = payload.length;
  const { indicator: size, header: offset } = frameSize(length);
  const frame = Buffer.allocUnsafe(offset + 4 + length);
  frame.writeUInt8(0x80 | opcode);
  frame.writeUInt8(0x80 | size, 1);
  if (size === 126) {
    frame.writeUInt16BE(length, 2);
  } else if (size === 127) {
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = randomBytes(4);
  mask.copy(frame, offset);
  for (let i = 0; i < length; i++) {
    frame[offset + 4 + i] = payload.readUInt8(i) ^ mask.readUInt8(i % 4);
  }
  socket.write(frame);
}

// thread/read can return the entire transcript in a single frame. Don't
// re-copy the accumulated payload on every socket read.
function byteReader(socket: Duplex): (count: number) => Promise<Buffer> {
  const stream: AsyncIterator<unknown> = socket[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  return async (count) => {
    const parts: Buffer[] = [];
    let remaining = count;
    while (remaining > pending.length) {
      parts.push(pending);
      remaining -= pending.length;
      const chunk = await stream.next();
      if (!Buffer.isBuffer(chunk.value)) {
        throw new Error("Codex control socket closed");
      }
      pending = chunk.value;
    }
    const tail = pending.subarray(0, remaining);
    pending = pending.subarray(remaining);
    return parts.length === 0 ? tail : Buffer.concat([...parts, tail]);
  };
}

async function readFrame(read: (count: number) => Promise<Buffer>) {
  const header = await read(2);
  const first = header.readUInt8(0);
  const size = header.readUInt8(1);
  if ((first & 0x70) !== 0 || size >= 128) {
    throw new Error("Unexpected WebSocket extensions or masked server frame");
  }
  let length = size;
  if (size === 126) {
    length = (await read(2)).readUInt16BE();
  } else if (size === 127) {
    length = Number((await read(8)).readBigUInt64BE());
  }
  return { opcode: first & 15, final: (first & 128) !== 0, payload: await read(length) };
}

async function* readMessages(socket: Duplex): AsyncGenerator<string> {
  const read = byteReader(socket);
  const fragments: Buffer[] = [];
  for (;;) {
    const { opcode, final, payload } = await readFrame(read);
    if (opcode === 9) {
      sendFrame(socket, 10, payload);
    } else if (opcode === (fragments.length === 0 ? 1 : 0)) {
      fragments.push(payload);
      if (final) {
        const body = fragments.length === 1 ? payload : Buffer.concat(fragments);
        fragments.length = 0;
        yield body.toString("utf8");
      }
    } else if (opcode !== 10) {
      throw new Error(`Codex control socket closed or unexpected opcode ${opcode}`);
    }
  }
}

async function response(messages: AsyncGenerator<string>, id: number): Promise<unknown> {
  for (;;) {
    const message = await messages.next();
    if (message.done === true) {
      throw new Error("Codex control socket closed");
    }
    const rpc: unknown = JSON.parse(message.value);
    if (!isRecord(rpc) || rpc.id !== id || typeof rpc.method === "string") {
      continue;
    }
    if (!("result" in rpc) || isRecord(rpc.error)) {
      throw new Error("Codex control RPC failed");
    }
    return rpc.result;
  }
}

function activeTurnId(result: unknown): string | undefined {
  const thread = isRecord(result) ? result.thread : undefined;
  if (
    !isRecord(thread) ||
    !isRecord(thread.status) ||
    thread.status.type !== "active" ||
    !isUnknownArray(thread.turns)
  ) {
    return undefined;
  }
  const turn = thread.turns.findLast((item) => isRecord(item) && item.status === "inProgress");
  return isRecord(turn) && typeof turn.id === "string" ? turn.id : undefined;
}

async function steer(socket: Duplex, threadId: string, text: string): Promise<WakeDeliveryResult> {
  const messages = readMessages(socket);
  const send = (method: string, id?: number, params?: unknown) => {
    sendFrame(socket, 1, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
  };
  send("initialize", 1, CODEX_INITIALIZE);
  await response(messages, 1);
  send("initialized");
  send("thread/read", 2, { threadId, includeTurns: true });
  const expectedTurnId = activeTurnId(await response(messages, 2));
  if (expectedTurnId === undefined) {
    return { ok: false, reason: "no_active_turn" };
  }
  send("turn/steer", 3, { threadId, expectedTurnId, input: [{ type: "text", text }] });
  await response(messages, 3);
  return { ok: true };
}

export async function trySteerCodexDaemon(
  threadId: string,
  text: string,
  codexHome = defaultCodexHome(),
): Promise<WakeDeliveryResult> {
  const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
  if (!existsSync(socketPath)) {
    return { ok: false, reason: "no_control_socket" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  let socket: Duplex | undefined;
  try {
    socket = await upgrade(socketPath, controller.signal);
    controller.signal.throwIfAborted();
    controller.signal.addEventListener("abort", () => socket?.destroy(), { once: true });
    return await steer(socket, threadId, text);
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  } finally {
    clearTimeout(timer);
    socket?.destroy();
  }
}
