import net from "node:net";
import { isRecord } from "../shared/unknown.ts";
import { createMessageReader, MAX_FRAME_SIZE_BYTES, writeFrame } from "./broker/framing.ts";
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
  const writable = () => socket.writable && !socket.writableNeedDrain;
  const read = createMessageReader(
    (msg) => {
      if (!isRecord(msg) || msg["type"] !== "publish-leads" || msg["version"] !== 1) {
        stop();
        return;
      }
      if (!writeFrame(socket, JSON.stringify(msg))) {
        process.stdin.pause();
      }
    },
    stop,
    MAX_FRAME_SIZE_BYTES,
    () => !writable(),
  );
  let ended = false;
  function resume(): void {
    if (!writable()) {
      return;
    }
    read(Buffer.alloc(0));
    if (writable()) {
      if (ended) {
        read.finish();
        socket.end();
      } else {
        process.stdin.resume();
      }
    }
  }
  socket.on("drain", resume);
  process.stdin.on("end", () => {
    ended = true;
    resume();
  });
  process.stdin.on("data", read);
}
