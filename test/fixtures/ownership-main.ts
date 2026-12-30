import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { ensureActor, ownIdentity } from "../../src/agent/process.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { launchSchema } from "../../src/agent/contracts.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { assertRecord } from "../support/assertions.ts";

const root = process.argv[2];
if (root === undefined) {
  throw new Error("Missing isolated ownership root");
}
const base = join(root, "owner");
const launch: unknown = JSON.parse(readFileSync(join(root, "launch.json"), "utf8"));
assertValid(launchSchema, launch);
const holdSocket = join(root, `hold-${process.pid}.sock`);
if (Buffer.byteLength(holdSocket) >= 104) {
  throw new Error(`Ownership hold socket path is too long: ${holdSocket}`);
}
const holdUrl = pathToFileURL(join(import.meta.dirname, "ownership-hold.mjs")).href;
const heldConnections = new Set<Socket>();
const heldWaiters = new Set<() => void>();
let heldConnectionsSeen = 0;
const holdServer = createServer((socket) => {
  socket.setEncoding("utf8");
  socket.once("data", (chunk: string) => {
    if (chunk !== "held\n") {
      socket.destroy();
      return;
    }
    heldConnectionsSeen += 1;
    heldConnections.add(socket);
    socket.once("close", () => heldConnections.delete(socket));
    for (const resume of heldWaiters) {
      resume();
    }
    heldWaiters.clear();
  });
});
let held: OwnershipLock | undefined;
const shutdown = () => {
  held?.close();
  for (const socket of heldConnections) {
    socket.destroy();
  }
  if (holdServer.listening) {
    holdServer.close();
  }
  process.exit(0);
};
process.on("disconnect", shutdown);
if (!process.connected) {
  shutdown();
}
await new Promise<void>((resolve, reject) => {
  holdServer.once("error", reject);
  holdServer.listen(holdSocket, () => resolve());
});
if (!process.connected) {
  shutdown();
}
const waitForHeldConnection = (/** @type {number} */ after: number) =>
  new Promise<void>((resolve, reject) => {
    if (heldConnectionsSeen > after) {
      resolve();
      return;
    }
    let done = () => {};
    const timer = setTimeout(() => {
      heldWaiters.delete(done);
      reject(new Error("Fixture runner did not establish its hold connection."));
    }, 5000);
    done = () => {
      clearTimeout(timer);
      resolve();
    };
    heldWaiters.add(done);
  });
const actorFile = join(base, "run/actor.lock/process.json");
const readActorPid = () => {
  try {
    const saved: unknown = JSON.parse(readFileSync(actorFile, "utf8"));
    assertRecord(saved);
    return typeof saved["pid"] === "number" ? saved["pid"] : undefined;
  } catch {
    return;
  }
};
process.on("message", (message: unknown) => {
  assertRecord(message);
  const action = message["action"];
  const execute = async () => {
    if (action === "hold") {
      held = new OwnershipLock(base);
    } else if (action === "release") {
      held?.close();
      held = undefined;
    } else if (action === "attach") {
      publishAttachment(base, ownIdentity(), `main-${process.pid}`, false);
    } else if (action === "ensure" || action === "spawn-failure") {
      // Real runners stop at the preload hold, before SDK/provider effects, until this owner exits.
      const previousPid = action === "ensure" ? readActorPid() : undefined;
      const heldBefore = heldConnectionsSeen;
      const priorOptions = process.env["NODE_OPTIONS"];
      const priorHold = process.env["PI_OWNERSHIP_HOLD_SOCKET"];
      process.env["NODE_OPTIONS"] = `--import=${holdUrl}`;
      process.env["PI_OWNERSHIP_HOLD_SOCKET"] = holdSocket;
      try {
        await ensureActor(
          base,
          action === "spawn-failure" ? { ...launch, cwd: join(root, "missing") } : launch,
        );
      } finally {
        if (priorOptions === undefined) {
          delete process.env["NODE_OPTIONS"];
        } else {
          process.env["NODE_OPTIONS"] = priorOptions;
        }
        if (priorHold === undefined) {
          delete process.env["PI_OWNERSHIP_HOLD_SOCKET"];
        } else {
          process.env["PI_OWNERSHIP_HOLD_SOCKET"] = priorHold;
        }
      }
      const record: unknown = JSON.parse(readFileSync(actorFile, "utf8"));
      assertRecord(record);
      if (action === "ensure" && record["pid"] !== previousPid) {
        await waitForHeldConnection(heldBefore);
      }
      return { record };
    }
    return {};
  };
  execute()
    .then((result) => process.send?.({ action, ok: true, ...result }))
    .catch((error: unknown) => {
      process.send?.({
        action,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
});
process.send?.({ ready: true });
