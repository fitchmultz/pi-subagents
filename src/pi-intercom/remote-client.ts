import { hasErrorCode } from "../shared/unknown.ts";
import { IntercomClient } from "./broker/client.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";
import { loadConfig } from "./config.ts";
import { REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import type { SessionInfo } from "./types.ts";

type Session = Pick<SessionInfo, "name" | "cwd" | "relaySenderId" | "nativeSender" | "originPeer">;

/** Join only an existing broker. One-shot clients never start or upgrade it. */
export async function joinBroker(
  session: Session,
  signal?: AbortSignal,
): Promise<IntercomClient | undefined> {
  signal?.throwIfAborted();
  if (!isOwnedBrokerSocket(getBrokerSocketPath())) {
    return undefined;
  }
  const { sendTimeoutMs, listTimeoutMs } = loadConfig();
  const client = new IntercomClient({ sendTimeoutMs, listTimeoutMs });
  client.on("error", () => {
    // The pending request rejects with the same failure.
  });
  try {
    // Each command gets its own broker-assigned connection ID, even for the same sender.
    await client.connect({ ...session, model: REMOTE_CLI_MODEL }, undefined, signal);
  } catch (error) {
    await client.disconnect();
    signal?.throwIfAborted();
    if (hasErrorCode(error, "ECONNREFUSED") || hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  return client;
}
