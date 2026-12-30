import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type WebSocket, WebSocketServer } from "ws";
import { json } from "./assertions.ts";
import { deferCleanup, removeTempDir } from "./cleanup.ts";

export function shortCodexHome(t: TestContext): string {
  const dir = mkdtempSync("/tmp/icx-");
  deferCleanup(t, () => removeTempDir(dir));
  return dir;
}

type Mode = "active" | "idle" | "rejected" | "noTurn" | "stall" | "stopping";

function reply(socket: WebSocket, request: Record<string, unknown>, mode: Mode): void {
  const { method, id } = request;
  if (method === "initialize" && mode !== "stall") {
    socket.send(JSON.stringify({ id, result: {} }));
  } else if (method === "thread/read") {
    const thread = {
      status: { type: mode === "idle" || mode === "stopping" ? "idle" : "active" },
      turns: [],
      preview: "x".repeat(70000),
    };
    const body = JSON.stringify({ id, result: { thread } });
    socket.send(JSON.stringify({ method: "thread/status/changed" }));
    socket.send(body.slice(0, 200), { fin: false });
    socket.ping("hello");
    socket.send(body.slice(200));
  } else if (method === "thread/turns/list") {
    const data = [{ id: "current", status: mode === "noTurn" ? "completed" : "inProgress" }];
    socket.send(JSON.stringify({ id, result: { data } }));
  } else if (method === "turn/steer") {
    const result =
      mode === "rejected"
        ? { error: { code: -32600, message: "turn changed" } }
        : { result: { turnId: "current" } };
    socket.send(JSON.stringify({ id, ...result }));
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
  readonly releaseRead: () => void;
}> {
  const calls: Record<string, unknown>[] = [];
  const pongs: string[] = [];
  const closed = Promise.withResolvers<undefined>();
  let heldRead: (() => void) | undefined;
  const directory = join(home, "app-server-control");
  mkdirSync(directory);
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("pong", (data) => pongs.push(data.toString()));
    socket.on("close", () => closed.resolve(undefined));
    socket.on("message", (data) => {
      assert.ok(Buffer.isBuffer(data));
      const call = json(data.toString("utf8"));
      calls.push(call);
      if (mode === "stopping" && call["method"] === "thread/read") {
        heldRead = () => reply(socket, call, mode);
        return;
      }
      reply(socket, call, mode);
    });
  });
  server.listen(join(directory, "app-server-control.sock"));
  await once(server, "listening");
  deferCleanup(t, async () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
    await server[Symbol.asyncDispose]();
  });
  return {
    calls,
    pongs,
    closed: closed.promise,
    releaseRead: () => {
      assert.ok(heldRead);
      heldRead();
    },
  };
}
