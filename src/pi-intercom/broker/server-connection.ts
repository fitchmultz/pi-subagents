import type net from "node:net";
import { createMessageReader } from "./framing.ts";
import { assertMainParent } from "./targets.ts";
import { isSessionRegistration, type SessionInfo } from "../types.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";

export function registeredSessionInfo(
  msg: UnknownRecord,
  sessions: ReadonlyMap<string, { readonly info: SessionInfo }>,
): Omit<SessionInfo, "id"> {
  if (!isSessionRegistration(msg.session)) {
    throw new Error("Invalid register message");
  }
  assertMainParent(msg.session, sessions);
  return {
    ...msg.session,
    guardedDelivery: msg.guardedDelivery === 1 ? msg.session.guardedDelivery : undefined,
    lastSeen: msg.session.lastSeen ?? Date.now(),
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
  socket.on(
    "data",
    createMessageReader(
      (message) =>
        handleMessage(socket, message, sessionId, (id) => {
          sessionId = id;
        }),
      (error) => {
        socket.destroy(error);
      },
    ),
  );
  socket.on("close", () => {
    if (sessionId !== null) {
      disconnected(sessionId, socket);
    }
  });
  socket.on("error", (error: Error) => {
    console.error("Socket error:", error);
  });
}
