import assert from "node:assert/strict";
import net from "node:net";
import type { TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { deferCleanup } from "./cleanup.ts";
import { waitFor } from "./native-readiness.ts";

/** Connect a fixture peer on the suite broker and guarantee LIFO disconnect cleanup. */
export async function connectPeer(
  t: TestContext,
  root: string,
  info: Readonly<Partial<Omit<SessionInfo, "id">>> = {},
  id?: string,
): Promise<IntercomClient> {
  const client = new IntercomClient();
  deferCleanup(t, () => client.disconnect());
  await client.connect({ cwd: root, model: "fixture", ...info }, id);
  return client;
}

/** Attach a deterministic full-page `last_request` responder and record observed request IDs. */
export function attachLastResponse(
  client: IntercomClient,
  page: Readonly<{
    readonly id: string;
    readonly name?: string;
    readonly cwd: string;
    readonly entryId: string;
    readonly text: string;
  }>,
): readonly string[] {
  const reads: string[] = [];
  client.on("last_request", ({ requestId }: { readonly requestId: string }) => {
    reads.push(requestId);
    client.respondLast(requestId, {
      session: {
        id: page.id,
        ...(page.name === undefined ? {} : { name: page.name }),
        cwd: page.cwd,
        model: "fixture",
      },
      entryId: page.entryId,
      text: page.text,
      offset: 0,
      totalLength: page.text.length,
    });
  });
  return reads;
}

/** Hold the first framed broker socket write matching `match` until released. */
export function holdBrokerWrite(
  t: TestContext,
  match: (payload: string) => boolean,
): {
  readonly waitForHeld: (description: string) => Promise<void>;
  readonly release: () => void;
} {
  const write: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.equal(typeof write, "function");
  if (typeof write !== "function") {
    throw new Error("Socket write unavailable");
  }
  let captured:
    | { readonly socket: net.Socket; readonly args: Parameters<net.Socket["write"]> }
    | undefined;
  let released = false;
  const mock = t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (captured === undefined && Buffer.isBuffer(chunk) && match(chunk.subarray(4).toString())) {
        captured = { socket: this, args };
        return true;
      }
      return Reflect.apply(write, this, args) === true;
    },
  );
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    mock.mock.restore();
    if (captured !== undefined && !captured.socket.destroyed) {
      Reflect.apply(write, captured.socket, captured.args);
    }
  };
  deferCleanup(t, release);
  return {
    waitForHeld: async (description: string) => {
      await waitFor(() => captured !== undefined, description);
    },
    release,
  };
}
