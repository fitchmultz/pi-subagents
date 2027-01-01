import net from "node:net";
import { isRecord } from "../../shared/unknown.ts";
import { normalizeMessage, normalizeSessionInfo } from "../types.ts";
import { finiteNumber } from "../validation.ts";
import { createMessageReader, intercomMessageSizeBytes, writeMessage } from "./framing.ts";
import type { BrokerPublication, candidatePaths } from "./pid.ts";
import type { ParkablePeer } from "./parked.ts";
import type { RecoveryRoster } from "./recovery.ts";
import type { StandbyCandidate } from "./standby-candidate.ts";
import { waitForOwnerExit, type takeoverOwner } from "./spawn.ts";
import { markBrokerTransition } from "./transition.ts";
import { brokerPackageBuild } from "./version.ts";

function orphanTimestamp(value: unknown): value is number {
  return finiteNumber(value) && value >= 0;
}

function unknownRecovery(frame: Record<string, unknown>, until: number): number | undefined {
  if (frame["rosterRecovery"] !== 1) {
    return until;
  }
  const previous = frame["unknownUntil"];
  return typeof previous === "number" && Number.isSafeInteger(previous)
    ? Math.min(until, previous)
    : undefined;
}

/** Keep each frame within its original admission bound, including full-sized deliveries. */
export function sendHandoff(
  socket: net.Socket,
  peers: ReadonlyMap<string, ParkablePeer>,
  recovery: RecoveryRoster | undefined,
): void {
  for (const peer of peers.values()) {
    const parked = peer.parked;
    if (!parked) {
      continue;
    }
    const { parking, lastMessages, receiptReads, wakeResults, wakeNotices } = peer;
    const orphanedAt = parked.kind === "parked" ? parked.orphanedAt : undefined;
    writeMessage(socket, {
      type: "upgrade_parked",
      info: peer.info,
      ...(orphanTimestamp(orphanedAt) ? { orphanedAt } : {}),
    });
    writeMessage(socket, {
      type: "features",
      parking,
      lastMessages,
      receiptReads,
      wakeResults,
      wakeNotices,
    });
    if (parked.lastFailure !== undefined) {
      writeMessage(socket, { type: "failure", reason: parked.lastFailure });
    }
    for (const { from, message } of parked.retained) {
      writeMessage(socket, { type: "message", from, message });
    }
  }
  if (recovery !== undefined) {
    for (const peer of recovery.snapshot(peers.values())) {
      writeMessage(socket, { type: "upgrade_expected", ...peer });
    }
  }
  writeMessage(socket, {
    type: "upgrade_prepared",
    ...(recovery !== undefined && { rosterRecovery: 1, unknownUntil: recovery.unknownDeadline() }),
  });
}

function retainedDelivery(frame: Record<string, unknown>) {
  const from = normalizeSessionInfo(frame["from"]);
  const message = normalizeMessage(frame["message"]);
  if (!from || !message) {
    throw new Error("Invalid retained delivery");
  }
  const size = intercomMessageSizeBytes({ type: "message", from, message });
  return { from, message, sender: undefined, size };
}

/** Unpublished until upgrade_prepared; all sockets and wake attempts belong to the old process. */
function importer(peers: Map<string, ParkablePeer>) {
  let current: ParkablePeer | undefined;
  return (frame: Record<string, unknown>) => {
    if (frame["type"] === "upgrade_parked") {
      const info = normalizeSessionInfo(frame["info"]);
      if (!info || peers.has(info.id)) {
        throw new Error("Invalid parked identity");
      }
      current = {
        socket: undefined,
        info,
        lastMessages: false,
        receiptReads: false,
        parking: false,
        wakeNotices: false,
        wakeResults: false,
        parked: {
          kind: "parked",
          retained: [],
          wake: { kind: "idle" },
          ...(orphanTimestamp(frame["orphanedAt"]) ? { orphanedAt: frame["orphanedAt"] } : {}),
        },
      };
      peers.set(info.id, current);
      return;
    }
    if (current?.parked === undefined) {
      throw new Error("Expected parked identity");
    }
    if (frame["type"] === "features") {
      current = {
        ...current,
        parking: frame["parking"] === true,
        lastMessages: frame["lastMessages"] === true,
        receiptReads: frame["receiptReads"] === true,
        wakeNotices: frame["wakeNotices"] === true,
        wakeResults: frame["wakeResults"] === true,
      };
      peers.set(current.info.id, current);
    } else if (frame["type"] === "failure" && typeof frame["reason"] === "string") {
      current.parked.lastFailure = frame["reason"];
    } else if (frame["type"] === "message") {
      current.parked.retained.push(retainedDelivery(frame));
    } else {
      throw new Error("Unexpected upgrade frame");
    }
  };
}

export async function prepareHandoff(
  peers: Map<string, ParkablePeer>,
  recovery: RecoveryRoster,
  standby: StandbyCandidate,
  generation: string,
  candidate: ReturnType<typeof candidatePaths> & { readonly upgrade: boolean },
  publication: BrokerPublication,
  previous: Awaited<ReturnType<typeof takeoverOwner>>,
): Promise<number> {
  const socket = net.connect(publication.socketPath);
  const receive = importer(peers);
  let failure: Error | undefined;
  let until: number | undefined;
  let unknownUntil: number | undefined;
  try {
    const result = await new Promise<"incomplete" | "prepared" | "finished">((resolve) => {
      let prepared = false;
      socket.setTimeout(5000, () =>
        socket.destroy(new Error("Broker upgrade preparation timed out")),
      );
      socket.once("connect", () =>
        writeMessage(socket, {
          type: "prepare_upgrade",
          ...brokerPackageBuild(),
          pid: process.pid,
          ...candidate,
          rosterRecovery: 1,
          standby: generation,
          standbyLead: 1,
        }),
      );
      socket.once("error", (error) => {
        failure = error;
      });
      socket.once("close", () => resolve(prepared ? "prepared" : "incomplete"));
      socket.on(
        "data",
        createMessageReader(
          (frame) => {
            if (!isRecord(frame)) {
              throw new Error("Invalid broker upgrade response");
            }
            if (!prepared && standby.control(socket, frame)) {
              return;
            }
            if (frame["type"] === "upgrade_prepared") {
              until = markBrokerTransition();
              unknownUntil = unknownRecovery(frame, until);
              prepared = true;
              socket.setTimeout(5000);
              writeMessage(socket, { type: "ready_to_commit" });
            } else if (frame["type"] === "upgrade_committed") {
              if (!prepared || !publication.isSocketPublished()) {
                throw new Error("Broker socket was not published");
              }
              writeMessage(socket, { type: "upgrade_ack" });
            } else if (frame["type"] === "upgrade_published" && publication.isPublished()) {
              writeMessage(socket, { type: "publication_ack" });
            } else if (frame["type"] === "upgrade_finished" && publication.isPublished()) {
              resolve("finished");
            } else if (frame["type"] === "upgrade_expected" && !prepared) {
              recovery.import(frame);
            } else {
              receive(frame);
            }
          },
          (error) => socket.destroy(error),
        ),
      );
    });
    if (
      until === undefined ||
      (result !== "finished" &&
        (result !== "prepared" || !(await waitForOwnerExit(previous, 1000))))
    ) {
      throw failure ?? new Error("Broker closed before committing upgrade");
    }
    if (result !== "finished") {
      // The only other copy of the frozen snapshot died. We still own the spawn claim.
      publication.publish(previous.pid);
    }
    recovery.start(until, unknownUntil);
    return until;
  } finally {
    socket.destroy();
  }
}
