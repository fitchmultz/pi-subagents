import net from "node:net";

// Hold a spawned fixture runner before its entry module until the owning fixture exits.
const endpoint = process.env["PI_OWNERSHIP_HOLD_SOCKET"];
if (endpoint !== undefined && endpoint !== "") {
  const socket = net.connect(endpoint);
  socket.once("connect", () => socket.write("held\n"));
  socket.once("error", () => process.exit(1));
  socket.once("close", () => process.exit(0));
  await new Promise(() => {});
}
