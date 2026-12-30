import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerRuntimeDir, getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { brokerPidRecord } from "../../src/pi-intercom/broker/pid.ts";
import { brokerPackageBuild } from "../../src/pi-intercom/broker/version.ts";
import { isRecord } from "../../src/shared/unknown.ts";

const [logPath, mode = "takeover", ...args] = process.argv.slice(2);
assert.ok(logPath !== undefined && logPath !== "", "expected a fake broker log path");
appendFileSync(
  logPath,
  `${JSON.stringify({ args, agentDir: process.env["PI_CODING_AGENT_DIR"] ?? null })}\n`,
);
if (mode !== "takeover") {
  process.exit(1);
}

const replaceIndex = args.indexOf("--replace-pid");
const replacePid = Number(args[replaceIndex + 1]);
assert.ok(replaceIndex >= 0 && Number.isSafeInteger(replacePid), "expected --replace-pid");
const runtimeDir = getBrokerRuntimeDir();
const socketPath = getBrokerSocketPath();
rmSync(socketPath, { force: true });
const build = brokerPackageBuild();
const server = net.createServer((socket) => {
  socket.on("error", () => undefined);
  socket.on(
    "data",
    createMessageReader(
      (msg) => {
        if (isRecord(msg) && msg["type"] === "broker_status") {
          writeMessage(socket, {
            type: "broker_status",
            pid: process.pid,
            ...build,
            agentDir: process.env["PI_CODING_AGENT_DIR"],
          });
          socket.end();
        }
      },
      (error) => socket.destroy(error),
    ),
  );
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(socketPath, resolve);
});
writeFileSync(join(runtimeDir, "broker.pid"), brokerPidRecord());
try {
  process.kill(replacePid, "SIGTERM");
} catch {
  // The incumbent may already have exited during handoff.
}
