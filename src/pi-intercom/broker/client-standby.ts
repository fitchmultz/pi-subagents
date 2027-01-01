import { addAbortListener } from "node:events";
import { basename, dirname, join, resolve as absolute } from "node:path";
import { isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import { asError } from "../validation.ts";
import {
  BROKER_REGISTRATION_TIMEOUT_MS,
  BrokerConnection,
  connectOwnedBrokerSocket,
} from "./connection.ts";
import { writableSocket, writeMessage } from "./framing.ts";

interface Offer {
  readonly socketPath: string;
  readonly ticket: string;
  readonly generation: string;
  readonly sessionId: string;
  readonly until: number;
}

function standbyOffer(
  message: UnknownRecord,
  sessionId: string,
  incumbentPath: string,
): Offer | undefined {
  const { socketPath, ticket, generation, until } = message;
  const runtime = dirname(absolute(incumbentPath));
  if (
    message["sessionId"] !== sessionId ||
    typeof socketPath !== "string" ||
    !/^c[1-9]\d*$/.test(basename(socketPath)) ||
    dirname(socketPath) !== runtime ||
    socketPath !== join(runtime, basename(socketPath)) ||
    typeof ticket !== "string" ||
    ticket === "" ||
    typeof generation !== "string" ||
    generation === "" ||
    typeof until !== "number" ||
    !Number.isSafeInteger(until) ||
    until <= Date.now()
  ) {
    return;
  }
  return { socketPath, ticket, generation, sessionId, until };
}

interface Switch {
  readonly offer: Offer;
  readonly old: BrokerConnection;
  readonly controller: AbortController;
  readonly timer: NodeJS.Timeout;
  readonly released: AbortController;
  phase: "staging" | "fencing" | "committed";
  candidate?: BrokerConnection;
  ready: boolean;
  fenced: boolean;
  cutover: boolean;
  oldError?: Readonly<Error>;
}

interface Handlers {
  readonly message: (connection: BrokerConnection, message: unknown) => void;
  readonly error: (connection: BrokerConnection, error: Readonly<Error>) => void;
  readonly closed: (
    connection: BrokerConnection,
    error: Readonly<Error>,
    expected: boolean,
    recover?: boolean,
  ) => void;
  readonly drained: () => void;
  readonly resume: () => void;
  readonly promote: (
    old: BrokerConnection,
    candidate: BrokerConnection,
    registration: UnknownRecord,
    ticket: string,
  ) => void;
}

/** The incumbent stays authoritative until it fences and the candidate confirms promotion. */
export class ClientStandby {
  private active: Switch | undefined;
  private readonly handlers: Handlers;
  incumbent: { readonly path: string; readonly registration: UnknownRecord } | undefined;

  constructor(handlers: Handlers) {
    this.handlers = handlers;
  }

  get fencing(): boolean {
    return this.active !== undefined && this.active.phase !== "staging";
  }

  get drained(): boolean {
    return this.active?.phase === "committed";
  }

  receive(old: BrokerConnection, message: UnknownRecord, sessionId: string): void {
    if (message["type"] === "standby_offer") {
      const incumbent = this.incumbent;
      if (incumbent?.registration["standby"] === 1 && this.active === undefined) {
        const offer = standbyOffer(message, sessionId, incumbent.path);
        if (offer) {
          this.stage(old, offer, incumbent.registration);
        }
      }
      return;
    }
    const active = this.active;
    if (!active || active.old !== old || active.offer.ticket !== message["ticket"]) {
      return;
    }
    switch (message["type"]) {
      case "standby_fence":
        if (active.phase === "staging") {
          active.phase = "fencing";
          this.confirmFence(active);
        }
        break;
      case "standby_abort":
        this.finish(active);
        this.handlers.resume();
        break;
      case "standby_commit":
        if (active.phase !== "fencing" || !active.fenced) {
          throw new Error("Received standby commit before acknowledging the fence");
        }
        active.phase = "committed";
        this.handlers.drained();
        if (active.candidate && writableSocket(active.candidate.socket)) {
          writeMessage(active.candidate.socket, {
            type: "standby_cutover",
            ticket: active.offer.ticket,
          });
          active.cutover = true;
        }
        break;
    }
  }

  private stage(old: BrokerConnection, offer: Offer, registration: UnknownRecord): void {
    const active: Switch = {
      old,
      offer,
      controller: new AbortController(),
      timer: setTimeout(
        () => this.expire(active),
        Math.min(offer.until - Date.now(), BROKER_REGISTRATION_TIMEOUT_MS),
      ),
      released: new AbortController(),
      phase: "staging",
      ready: false,
      fenced: false,
      cutover: false,
    };
    active.timer.unref();
    this.active = active;
    this.attach(active, registration).catch(() => {
      if (this.active === active) {
        this.candidateLost(active);
      }
    });
  }

  private async attach(active: Switch, registration: UnknownRecord): Promise<void> {
    const { offer } = active;
    const socket = await connectOwnedBrokerSocket(offer.socketPath, active.controller.signal);
    if (this.active !== active) {
      socket.destroy();
      return;
    }
    const candidate = new BrokerConnection(socket, {
      message: (message) => {
        if (this.active === active) {
          this.receiveCandidate(active, candidate, message);
        } else {
          this.handlers.message(candidate, message);
        }
      },
      error: (error) => this.handlers.error(candidate, error),
      closed: (error, expected) => {
        if (this.active === active) {
          this.candidateLost(active);
        } else {
          this.handlers.closed(candidate, error, expected);
        }
      },
    });
    active.candidate = candidate;
    writeMessage(socket, {
      type: "standby_attach",
      ticket: offer.ticket,
      generation: offer.generation,
      registration,
    });
  }

  private receiveCandidate(active: Switch, candidate: BrokerConnection, message: unknown): void {
    const { offer } = active;
    if (
      !active.ready &&
      isRecord(message) &&
      message["type"] === "standby_ready" &&
      message["ticket"] === offer.ticket &&
      message["generation"] === offer.generation
    ) {
      active.ready = true;
      this.confirmFence(active);
      return;
    }
    if (
      !active.cutover ||
      !isRecord(message) ||
      message["type"] !== "registered" ||
      message["sessionId"] !== offer.sessionId ||
      !isRecord(message["standby"]) ||
      message["standby"]["ticket"] !== offer.ticket ||
      message["standby"]["generation"] !== offer.generation
    ) {
      throw new Error("Invalid standby candidate response");
    }
    candidate.promote();
    this.finish(active, candidate);
    this.handlers.promote(active.old, candidate, message, offer.ticket);
  }

  private confirmFence(active: Switch): void {
    if (active.phase === "fencing" && active.ready && !active.fenced) {
      writeMessage(active.old.socket, { type: "standby_fenced", ticket: active.offer.ticket });
      active.fenced = true;
    }
  }

  private candidateLost(active: Switch): void {
    active.candidate?.socket.destroy();
    delete active.candidate;
    if (active.phase === "staging" || active.oldError) {
      this.expire(active);
    }
    // After a fence only the incumbent's explicit abort can make it writable again.
  }

  private expire(active: Switch): void {
    this.finish(active);
    if (active.oldError) {
      this.handlers.closed(active.old, active.oldError, false, true);
    } else if (active.phase !== "staging") {
      active.old.socket.destroy();
      if (active.phase === "committed") {
        this.handlers.closed(active.old, new Error("Standby promotion timed out"), false, true);
      }
    }
  }

  /** The old broker may exit after its final frame before candidate promotion arrives. */
  retainAfterOldClose(old: BrokerConnection, error: Readonly<Error>): boolean {
    const active = this.active;
    if (active?.old === old && active.cutover && active.candidate) {
      active.oldError = error;
      return true;
    }
    return false;
  }

  cancel(): void {
    if (this.active) {
      this.finish(this.active);
    }
  }

  private finish(active: Switch, preserve?: BrokerConnection): void {
    this.active = undefined;
    clearTimeout(active.timer);
    active.controller.abort();
    if (active.candidate !== preserve) {
      active.candidate?.socket.destroy();
    }
    active.released.abort();
  }

  /** Only calls that have not written a frame wait here. Each keeps its own deadline. */
  async wait(
    timeout: number,
    signal: AbortSignal | undefined,
    timeoutError: () => Error,
  ): Promise<number> {
    const deadline = performance.now() + timeout;
    let remaining = timeout;
    while (this.fencing) {
      const released = this.active?.released.signal;
      if (!released) {
        break;
      }
      signal?.throwIfAborted();
      let cleanup: (() => void) | undefined;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(timeoutError()), remaining);
        timer.unref();
        const abort = signal && addAbortListener(signal, () => reject(asError(signal.reason)));
        const resume = addAbortListener(released, () => resolve());
        // Remove listeners even if an individual operation cancels while the fence survives.
        cleanup = () => {
          clearTimeout(timer);
          abort?.[Symbol.dispose]();
          resume[Symbol.dispose]();
        };
      }).finally(() => cleanup?.());
      signal?.throwIfAborted();
      remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        throw timeoutError();
      }
    }
    return remaining;
  }
}
