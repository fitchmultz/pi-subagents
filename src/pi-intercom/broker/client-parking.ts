import type net from "node:net";
import { writeMessage } from "./framing.ts";

/** Parking negotiation and its single outstanding broker acknowledgement. */
export class ParkRequests {
  private state:
    | { readonly kind: "idle" }
    | {
        readonly kind: "pending";
        readonly promise: Promise<boolean>;
        readonly resolve: (parked: boolean) => void;
        readonly timer: NodeJS.Timeout;
      } = { kind: "idle" };
  settle(parked: boolean): void {
    const state = this.state;
    this.state = { kind: "idle" };
    if (state.kind === "pending") {
      clearTimeout(state.timer);
      state.resolve(parked);
    }
  }
  /** True once the broker retains later input; false when it cannot or the socket closed. */
  request(
    socket: () => net.Socket,
    on: boolean,
    supported: boolean,
    timeout: number,
  ): Promise<boolean> {
    if (on && this.state.kind === "pending") {
      return this.state.promise;
    }
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    this.settle(false);
    if (on && supported) {
      const timer = setTimeout(() => this.settle(false), timeout);
      timer.unref();
      this.state = { kind: "pending", promise, resolve, timer };
    }
    try {
      if (supported) {
        writeMessage(socket(), { type: on ? "park" : "unpark" });
      }
      if (this.state.kind === "idle") {
        resolve(false);
      }
    } catch (error) {
      reject(error);
      this.settle(false);
    }
    return promise;
  }
}
