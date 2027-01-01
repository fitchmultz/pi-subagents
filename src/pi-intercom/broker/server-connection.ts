import type net from "node:net";
import { createMessageReader } from "./framing.ts";
import { isSessionRegistration, type SessionInfo } from "../types.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";

export function registeredSessionInfo(msg: UnknownRecord): Omit<SessionInfo, "id"> {
  if (!isSessionRegistration(msg["session"])) {
    throw new Error("Invalid register message");
  }
  return {
    ...msg["session"],
    guardedDelivery: msg["guardedDelivery"] === 1 ? msg["session"].guardedDelivery : undefined,
    lastSeen: msg["session"].lastSeen ?? Date.now(),
  };
}

type ClientMessageHandler = (
  socket: net.Socket,
  message: unknown,
  sessionId: string | null,
  registered: (id: string | null) => void,
) => void;

/** A server connection owns its registration identity until the socket closes. */
export function acceptBrokerConnection(
  socket: net.Socket,
  handleMessage: ClientMessageHandler,
  disconnected: (sessionId: string, socket: net.Socket) => void,
): void {
  let sessionId: string | null = null;
  socket.on("timeout", () => socket.destroy());
  socket.once("resume", () => socket.setTimeout(5000));
  const read = createMessageReader(
    (message) =>
      handleMessage(socket, message, sessionId, (id) => {
        sessionId = id;
      }),
    (error) => {
      socket.destroy(error);
    },
    undefined,
    () => socket.isPaused(),
  );
  socket.on("data", read);
  // A fence can pause this connection partway through a multi-frame read.
  socket.on("resume", () => read(Buffer.alloc(0)));
  socket.on("close", () => {
    if (sessionId !== null) {
      disconnected(sessionId, socket);
    }
  });
  socket.on("error", (error: Error) => {
    console.error("Socket error:", error);
  });
}
