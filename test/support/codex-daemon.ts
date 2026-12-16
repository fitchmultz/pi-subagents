import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TestContext } from "node:test";
import { json, text } from "./assertions.ts";
import { deferCleanup, removeTempDir } from "./cleanup.ts";

export function shortCodexHome(t: TestContext): string {
  const dir = mkdtempSync("/tmp/icx-");
  deferCleanup(t, () => removeTempDir(dir));
  return dir;
}

function serverFrame(opcode: number, textValue: string): Buffer {
  const bytes = Buffer.from(textValue);
  if (bytes.length < 126) {
    return Buffer.concat([Buffer.from([opcode, bytes.length]), bytes]);
  }
  if (bytes.length <= 65535) {
    return Buffer.concat([
      Buffer.from([opcode, 126, bytes.length >> 8, bytes.length & 255]),
      bytes,
    ]);
  }
  const header = Buffer.alloc(10);
  header.set([opcode, 127]);
  header.writeBigUInt64BE(BigInt(bytes.length), 2);
  return Buffer.concat([header, bytes]);
}

function consume(data: Buffer, receive: (opcode: number, body: string) => void): Buffer {
  let offset = 0;
  while (data.length - offset >= 6) {
    const first = data.readUInt8(offset);
    const second = data.readUInt8(offset + 1);
    assert.equal(first >> 7, 1);
    assert.equal(second >> 7, 1, "client frames must be masked");
    let length = second & 127;
    let mask = offset + 2;
    if (length === 126) {
      length = data.readUInt16BE(mask);
      mask += 2;
    } else if (length === 127) {
      if (data.length < mask + 8) {
        break;
      }
      length = Number(data.readBigUInt64BE(mask));
      mask += 8;
    }
    if (data.length < mask + 4 + length) {
      break;
    }
    const body = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      body[i] = data.readUInt8(mask + 4 + i) ^ data.readUInt8(mask + (i & 3));
    }
    receive(first & 15, body.toString("utf8"));
    offset = mask + 4 + length;
  }
  return data.subarray(offset);
}

type Mode = "active" | "idle" | "rejected" | "noTurn" | "stall";

function reply(socket: Duplex, request: Record<string, unknown>, mode: Mode): void {
  const { method, id } = request;
  if (method === "initialize") {
    if (mode !== "stall") {
      socket.write(serverFrame(0x81, JSON.stringify({ id, result: {} })));
    }
  } else if (method === "thread/read") {
    const thread = {
      status: { type: mode === "idle" ? "idle" : "active" },
      turns: [
        { id: "earlier", status: "completed", text: "x".repeat(70000) },
        { id: "current", status: mode === "noTurn" ? "completed" : "inProgress" },
      ],
    };
    const body = JSON.stringify({ id, result: { thread } });
    const frames = Buffer.concat([
      serverFrame(0x81, JSON.stringify({ method: "thread/status/changed" })),
      serverFrame(0x01, body.slice(0, 200)),
      serverFrame(0x89, "hello"),
      serverFrame(0x80, body.slice(200)),
    ]);
    socket.write(frames.subarray(0, 1));
    socket.write(frames.subarray(1));
  } else if (method === "turn/steer") {
    const result =
      mode === "rejected"
        ? { error: { code: -32600, message: "turn changed" } }
        : { result: { turnId: "current" } };
    socket.write(serverFrame(0x81, JSON.stringify({ id, ...result })));
  }
}

export async function startCodexDaemon(
  t: TestContext,
  home: string,
  mode: Mode,
): Promise<{
  readonly calls: Record<string, unknown>[];
  readonly pongs: string[];
  readonly closed: Promise<undefined>;
}> {
  const calls: Record<string, unknown>[] = [];
  const pongs: string[] = [];
  const closed = Promise.withResolvers<undefined>();
  const directory = join(home, "app-server-control");
  mkdirSync(directory);
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const key = text(req.headers["sec-websocket-key"]);
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let remaining: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      remaining = consume(Buffer.concat([remaining, chunk]), (opcode, body) => {
        if (opcode === 10) {
          pongs.push(body);
          return;
        }
        assert.equal(opcode, 1);
        const call = json(body);
        calls.push(call);
        reply(socket, call, mode);
      });
    });
    socket.on("end", () => socket.end());
    socket.on("close", () => closed.resolve(undefined));
    deferCleanup(t, () => {
      socket.destroy();
    });
  });
  server.listen(join(directory, "app-server-control.sock"));
  await once(server, "listening");
  deferCleanup(t, () => server[Symbol.asyncDispose]());
  return { calls, pongs, closed: closed.promise };
}
