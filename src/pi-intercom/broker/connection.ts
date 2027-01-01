import { addAbortListener } from "node:events";
import net from "node:net";
import { errorMessage } from "../../shared/unknown.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import type { RegistrationFrame } from "./client-registration.ts";
import { isOwnedBrokerSocket } from "./paths.ts";
import { createMessageReader, writeMessage } from "./framing.ts";

export const BROKER_REGISTRATION_TIMEOUT_MS = 10000;
export const BROKER_DISCONNECT_TIMEOUT_MS = 2000;
export const BROKER_CONNECT_TIMEOUT_MS = 500;

function connectSocket(socketPath: string, signal?: AbortSignal): Promise<net.Socket> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const finish = (error?: Readonly<Error>) => {
      clearTimeout(timeout);
      abort?.[Symbol.dispose]();
      socket.off("connect", onConnect);
      socket.off("error", onError);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    };
    const onConnect = () => finish();
    const onError = (error: Readonly<Error>) => finish(error);
    socket.once("connect", onConnect);
    socket.once("error", onError);
    const timeout = setTimeout(
      () => finish(new Error(`Connection timeout: ${socketPath}`)),
      BROKER_CONNECT_TIMEOUT_MS,
    );
    timeout.unref();
    const abort = signal && addAbortListener(signal, () => finish(connectionCancelled()));
  });
}

function connectionCancelled(): Error {
  return new Error("Intercom connection cancelled");
}

export async function connectOwnedBrokerSocket(
  socketPath: string,
  signal?: AbortSignal,
): Promise<net.Socket> {
  signal?.throwIfAborted();
  if (!isOwnedBrokerSocket(socketPath)) {
    throw new Error(`Intercom broker socket is unavailable: ${socketPath}`);
  }
  return await connectSocket(socketPath, signal);
}

interface TimedRequest {
  readonly reject: (error: Readonly<Error>) => void;
}

/** Map membership owns settlement; taking a request also releases its deadline. */
export class PendingRequests<T extends TimedRequest> {
  private readonly pending = new Map<
    string,
    { readonly value: T; readonly timer: NodeJS.Timeout }
  >();

  get(id: string): T | undefined {
    return this.pending.get(id)?.value;
  }

  set(id: string, value: T, timeoutMs: number, timeoutError: () => Error): void {
    if (this.pending.has(id)) {
      throw new Error(`Duplicate pending request: ${id}`);
    }
    const timer = setTimeout(() => this.take(id)?.reject(timeoutError()), timeoutMs);
    timer.unref();
    this.pending.set(id, { value, timer });
  }

  take(id: string): T | undefined {
    const pending = this.pending.get(id);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    return pending.value;
  }

  fail(error: Readonly<Error>): void {
    for (const id of this.pending.keys()) {
      this.take(id)?.reject(error);
    }
  }
}

interface ConnectionHandlers {
  readonly message: (message: unknown) => void;
  readonly error: (error: Readonly<Error>) => void;
  readonly closed: (error: Readonly<Error>, expected: boolean) => void;
}

type ConnectionPhase =
  | { readonly kind: "acquired" | "active" | "failed" | "closed" }
  | {
      readonly kind: "registering";
      readonly resolve: (result: "registered" | "reconnect") => void;
      readonly reject: (error: Readonly<Error>) => void;
      readonly timer: NodeJS.Timeout;
      readonly abort: Disposable | undefined;
    }
  | { readonly kind: "closing"; readonly task: Promise<void> };

/** One socket owns registration, read/error listeners, and graceful shutdown. */
export class BrokerConnection {
  private phase: ConnectionPhase = { kind: "acquired" };
  private failure: Readonly<Error> | null = null;
  private readonly reader: (data: Buffer) => void;

  readonly socket: net.Socket;
  private readonly handlers: ConnectionHandlers;

  constructor(socket: net.Socket, handlers: ConnectionHandlers) {
    this.socket = socket;
    this.handlers = handlers;
    this.reader = createMessageReader(
      (message) => {
        if (this.phase.kind !== "closing") {
          handlers.message(message);
        }
      },
      (error) =>
        this.onError(new Error(`Intercom protocol error: ${error.message}`, { cause: error })),
      undefined,
      () => socket.isPaused(),
    );
    socket.on("data", this.reader);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  start(
    registration: RegistrationFrame,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<"registered" | "reconnect"> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.beginDisconnect(new Error("Connection timeout")),
        timeoutMs,
      );
      timer.unref();
      const abort =
        signal &&
        addAbortListener(signal, () => {
          const error = connectionCancelled();
          if (registration.session.model === REMOTE_CLI_MODEL) {
            // A one-shot read deadline cannot wait for a broker paused during handoff.
            this.failRegistration(error);
          } else {
            this.beginDisconnect(error);
          }
        });
      this.phase = { kind: "registering", resolve, reject, timer, abort };
      try {
        writeMessage(this.socket, registration);
      } catch (error) {
        this.failRegistration(error instanceof Error ? error : new Error(errorMessage(error)));
      }
    });
  }

  confirmRegistration(): void {
    const pending = this.takeRegistration();
    if (pending !== undefined) {
      this.phase = { kind: "active" };
      pending.resolve("registered");
    }
  }

  /** The candidate's first authoritative frame completes the standby handshake. */
  promote(): void {
    if (this.phase.kind !== "acquired") {
      throw new Error("Standby connection cannot be promoted");
    }
    this.phase = { kind: "active" };
  }

  redirectRegistration(): void {
    this.takeRegistration()?.resolve("reconnect");
  }

  private takeRegistration() {
    const pending = this.phase;
    if (pending.kind !== "registering") {
      return;
    }
    clearTimeout(pending.timer);
    pending.abort?.[Symbol.dispose]();
    this.phase = { kind: "acquired" };
    return pending;
  }

  private failRegistration(error: Readonly<Error>): void {
    const pending = this.takeRegistration();
    this.phase = { kind: "failed" };
    this.failure = error;
    this.socket.destroy();
    pending?.reject(error);
  }

  private readonly onError = (error: Readonly<Error>): void => {
    if (this.phase.kind === "closing") {
      this.socket.destroy();
      return;
    }
    if (!this.registered) {
      this.failRegistration(error);
      return;
    }
    this.failure = error;
    try {
      this.handlers.error(error);
    } finally {
      this.socket.destroy();
    }
  };

  private readonly onClose = (): void => {
    const closing = this.phase.kind === "closing";
    const pending = this.takeRegistration();
    this.phase = { kind: "closed" };
    this.socket.off("data", this.reader);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
    pending?.reject(new Error("Connection closed before registration"));
    this.handlers.closed(this.failure ?? new Error("Client disconnected"), closing);
  };

  private get registered(): boolean {
    return this.phase.kind === "active";
  }

  isActive(): boolean {
    return (
      this.phase.kind === "active" &&
      !this.socket.destroyed &&
      !this.socket.writableEnded &&
      this.socket.writable
    );
  }

  resumeMessages(): void {
    if (this.isActive() && this.socket.isPaused()) {
      this.socket.resume();
      // A single read may contain more complete frames than the hook window can admit.
      this.reader(Buffer.alloc(0));
    }
  }

  disconnect(): Promise<void> {
    this.beginDisconnect();
    return this.phase.kind === "closing" ? this.phase.task : Promise.resolve();
  }

  private beginDisconnect(registrationError?: Readonly<Error>): void {
    const phase = this.phase;
    if (phase.kind === "closing" || phase.kind === "closed") {
      return;
    }
    const pending = this.takeRegistration();
    pending?.reject(registrationError ?? new Error("Client disconnected before registration"));
    this.failure = null;
    const task = new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        this.socket.destroy();
      }, BROKER_DISCONNECT_TIMEOUT_MS);
      timeout.unref();
      this.socket.once("close", finish);
    });
    this.phase = { kind: "closing", task };
    try {
      if (phase.kind === "active" || phase.kind === "registering") {
        // A queued register may already be visible. Unregister on the same
        // stream before EOF, then join the broker's close.
        writeMessage(this.socket, { type: "unregister" });
        this.socket.end();
      } else {
        this.socket.destroy();
      }
    } catch {
      this.socket.destroy();
    }
  }
}
