import { on, once } from "node:events";
import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { WakeDeliveryResult } from "../harness/types.ts";
import { errorMessage, isRecord } from "../validation.ts";
import {
  activeTurnSummary,
  CODEX_INITIALIZE,
  defaultCodexHome,
  latestTurnParams,
} from "./app-server.ts";

async function nextResponse(messages: AsyncIterator<unknown[]>, id: number): Promise<unknown> {
  for (;;) {
    const step = await messages.next();
    if (step.done === true) {
      throw new Error("Codex control socket closed");
    }
    const [data] = step.value;
    if (!Buffer.isBuffer(data)) {
      continue;
    }
    const rpc: unknown = JSON.parse(data.toString("utf8"));
    if (!isRecord(rpc) || rpc["id"] !== id || typeof rpc["method"] === "string") {
      continue;
    }
    if (!("result" in rpc) || isRecord(rpc["error"])) {
      throw new Error("Codex control RPC failed");
    }
    return rpc["result"];
  }
}

function isActiveThread(result: unknown): boolean {
  const thread = isRecord(result) ? result["thread"] : undefined;
  return isRecord(thread) && isRecord(thread["status"]) && thread["status"]["type"] === "active";
}

async function steer(
  socket: WebSocket,
  signal: AbortSignal,
  threadId: string,
  text: string,
): Promise<WakeDeliveryResult> {
  const messages: AsyncIterator<unknown[]> = on(socket, "message", {
    close: ["close"],
    signal,
  })[Symbol.asyncIterator]();
  try {
    if (socket.readyState !== WebSocket.OPEN) {
      return { ok: false, reason: "Codex control socket closed" };
    }
    const request = (id: number, method: string, params: unknown) => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return nextResponse(messages, id);
    };
    await request(1, "initialize", CODEX_INITIALIZE);
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
    if (!isActiveThread(await request(2, "thread/read", { threadId }))) {
      return { ok: false, reason: "no_active_turn" };
    }
    const latest = await request(3, "thread/turns/list", latestTurnParams(threadId));
    const expectedTurnId = activeTurnSummary(latest)?.["id"];
    if (typeof expectedTurnId !== "string") {
      return { ok: false, reason: "no_active_turn" };
    }
    await request(4, "turn/steer", { threadId, expectedTurnId, input: [{ type: "text", text }] });
    return { ok: true };
  } finally {
    await messages.return?.();
  }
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
  const signal = AbortSignal.timeout(1500);
  let socket: WebSocket | undefined;
  const terminate = () => socket?.terminate();
  try {
    socket = new WebSocket("ws://localhost/", {
      createConnection: () => net.connect({ path: socketPath }),
    });
    socket.on("error", () => undefined);
    signal.addEventListener("abort", terminate, { once: true });
    await once(socket, "open", { signal });
    return await steer(socket, signal, threadId, text);
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  } finally {
    signal.removeEventListener("abort", terminate);
    terminate();
  }
}
