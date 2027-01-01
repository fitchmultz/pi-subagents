import { lstatSync, type BigIntStats } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { hasErrorCode } from "../shared/unknown.ts";
import { IntercomClient, type IntercomClientOptions } from "./broker/client.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";
import { brokerTransitionActive } from "./broker/transition.ts";
import { readClaimOrderedOwner } from "./broker/upgrade.ts";
import { loadConfig } from "./config.ts";
import { REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import type { SessionInfo } from "./types.ts";

type Session = Pick<SessionInfo, "name" | "cwd" | "relaySenderId" | "nativeSender" | "originPeer">;

const UNAVAILABLE = "Intercom broker is temporarily unavailable; retry shortly.";

function listenerMiss(error: unknown): boolean {
  return hasErrorCode(error, "ECONNREFUSED") || hasErrorCode(error, "ENOENT");
}

async function connect(
  session: Session,
  timeouts: IntercomClientOptions,
  signal?: AbortSignal,
): Promise<IntercomClient> {
  const client = new IntercomClient(timeouts);
  client.on("error", () => {
    // The pending request rejects with the same failure.
  });
  try {
    // Each command gets its own broker-assigned connection ID, even for the same sender.
    await client.connect({ ...session, model: REMOTE_CLI_MODEL }, undefined, signal);
    signal?.throwIfAborted();
  } catch (error) {
    await client.disconnect();
    throw error;
  }
  return client;
}

/** Preserve the relay's single attempt, before any send is admitted. */
export async function joinSendBroker(session: Session): Promise<IntercomClient | undefined> {
  if (!isOwnedBrokerSocket(getBrokerSocketPath())) {
    return undefined;
  }
  try {
    return await connect(session, loadConfig());
  } catch (error) {
    if (listenerMiss(error)) {
      return undefined;
    }
    throw error;
  }
}

function observedSocket(path: string): BigIntStats | undefined {
  const socket = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (socket !== undefined && (!socket.isSocket() || Number(socket.uid) !== process.getuid?.())) {
    throw new Error(UNAVAILABLE);
  }
  return socket;
}

function sameSocket(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  return (
    before?.dev === after?.dev && before?.ino === after?.ino && before?.ctimeNs === after?.ctimeNs
  );
}

async function joinObservedSocket(
  session: Session,
  config: IntercomClientOptions,
  path: string,
  socket: BigIntStats | undefined,
  signal: AbortSignal,
): Promise<IntercomClient | undefined> {
  if (socket === undefined) {
    return;
  }
  try {
    return await connect(session, config, signal);
  } catch (error) {
    signal.throwIfAborted();
    // connect() checks the socket path again; it can vanish before dial.
    if (!listenerMiss(error) && sameSocket(socket, observedSocket(path))) {
      throw error;
    }
    return;
  }
}

async function readAvailability(
  path: string,
  socket: BigIntStats | undefined,
  signal: AbortSignal,
): Promise<"idle" | "changed" | "transition"> {
  const before = await readClaimOrderedOwner(signal);
  const current = observedSocket(path);
  const after = await readClaimOrderedOwner(signal);
  if (!sameSocket(socket, current)) {
    return "changed";
  }
  if (
    before.claiming ||
    after.claiming ||
    brokerTransitionActive() ||
    before.owner.kind !== after.owner.kind
  ) {
    return "transition";
  }
  if (after.owner.kind !== "absent") {
    throw new Error(UNAVAILABLE);
  }
  return "idle";
}

/** Read-only join. Undefined means verified idle, not simply a missing listener. */
export async function joinBroker(
  session: Session,
  signal?: AbortSignal,
): Promise<IntercomClient | undefined> {
  signal?.throwIfAborted();
  const path = getBrokerSocketPath();
  const config = loadConfig();
  // Start before the first dial: even a visible listener can pause registration.
  const budget = AbortSignal.timeout(config.listTimeoutMs);
  const attempt = signal === undefined ? budget : AbortSignal.any([signal, budget]);
  try {
    for (;;) {
      attempt.throwIfAborted();
      const socket = observedSocket(path);
      const client = await joinObservedSocket(session, config, path, socket, attempt);
      if (client !== undefined) {
        return client;
      }

      const availability = await readAvailability(path, socket, attempt);
      if (availability === "idle") {
        return;
      }

      if (availability === "transition") {
        await sleep(25, undefined, { signal: attempt });
      }
    }
  } catch (error) {
    if (budget.aborted && attempt.reason === budget.reason) {
      throw new Error(UNAVAILABLE, { cause: error });
    }
    attempt.throwIfAborted();
    throw error;
  }
}
