import net from "node:net";
import { isRecord } from "../shared/unknown.ts";
import { createMessageReader, writeMessage } from "./broker/framing.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";

// This entry point doubles as the capability check. A publication is not a
// session: never start a broker or forward arbitrary operations from SSH.
const path = getBrokerSocketPath();
if (isOwnedBrokerSocket(path)) {
  const socket = net.connect(path);
  const stop = () => socket.destroy();
  socket.on("error", stop);
  socket.on("close", () => process.stdin.destroy());
  process.stdout.on("error", stop);
  socket.pipe(process.stdout);
  process.stdin.on("error", stop);
  process.stdin.on("end", () => socket.end());
  process.stdin.on(
    "data",
    createMessageReader((msg) => {
      if (!isRecord(msg) || msg["type"] !== "publish-leads" || msg["version"] !== 1) {
        stop();
        return;
      }
      writeMessage(socket, msg);
    }, stop),
  );
}
