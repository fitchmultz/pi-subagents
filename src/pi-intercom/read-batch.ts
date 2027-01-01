import { addAbortListener } from "node:events";
import { errorMessage, isRecord, isUnknownArray } from "../shared/unknown.ts";
import type { IntercomClient } from "./broker/client.ts";
import {
  createMessageReader,
  encodeFrame,
  frameSizeError,
  serializeFrame,
} from "./broker/framing.ts";
import { MAX_PENDING_LAST_READS } from "./broker/last.ts";
import type { RemoteReply } from "./remote-cli.ts";
import { joinBroker } from "./remote-client.ts";
import { parseLastQuery, READ_BATCH_READY } from "./remote-protocol.ts";
import { withoutMachineKey, type LastMessageQuery } from "./types.ts";
import { isAddressName, safeLabel } from "./validation.ts";

type ReadItem = { readonly to: string; readonly query: LastMessageQuery };
type BatchItem = ReadItem | { readonly error: string };
interface Batch {
  readonly origin: string;
  readonly items: readonly BatchItem[];
}

function parseBatch(message: unknown): Batch {
  if (
    !isRecord(message) ||
    message["version"] !== 1 ||
    message["command"] !== "batch" ||
    !isAddressName(message["origin"]) ||
    !isUnknownArray(message["requests"]) ||
    message["requests"].length === 0
  ) {
    throw new Error("Expected a version 1 last-message batch request.");
  }
  const seen = new Set<string>();
  return {
    origin: message["origin"],
    items: message["requests"].map((item) => {
      if (!isRecord(item) || item["command"] !== "last" || item["exact"] !== true) {
        return { error: "Expected an exact-ID last-message request." };
      }
      const { to, device, query: rawQuery } = item;
      const query = parseLastQuery(rawQuery);
      if (
        !safeLabel(to) ||
        query === undefined ||
        (device !== undefined && !isAddressName(device))
      ) {
        return { error: "Expected a target and a last-message query." };
      }
      if (seen.has(to)) {
        return {
          error: `Duplicate batch target "${to}${device === undefined ? "" : `@${device}`}".`,
        };
      }
      seen.add(to);
      return { to, query };
    }),
  };
}

async function readItem(
  client: IntercomClient | undefined,
  item: BatchItem,
  unavailable: string,
  signal: AbortSignal,
): Promise<RemoteReply> {
  if ("error" in item || client === undefined) {
    return { version: 1, error: "error" in item ? item.error : unavailable };
  }
  try {
    // The broker checks exact identity and visibility, including parked children.
    // A complete roster is not needed to reach an already-known healthy peer.
    const result = await client.last({ to: item.to, exact: true }, item.query, signal);
    return "error" in result
      ? { version: 1, error: result.error }
      : { version: 1, result: { ...result, session: withoutMachineKey(result.session) } };
  } catch (error) {
    return { version: 1, error: errorMessage(error) };
  }
}

async function write(chunk: string | Buffer, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  const abort = addAbortListener(signal, () => reject(signal.reason));
  try {
    process.stdout.write(chunk, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve(undefined);
      }
    });
    await promise;
  } finally {
    abort[Symbol.dispose]();
  }
}

function replyFrame(index: number, reply: RemoteReply): Buffer {
  const frame = { version: 1, index, reply };
  const serialized = serializeFrame(frame);
  const tooLarge = frameSizeError(serialized.size);
  return encodeFrame(
    tooLarge === null
      ? serialized
      : serializeFrame({ ...frame, reply: { version: 1, error: tooLarge.message } }),
  );
}

async function serve(batch: Batch, signal: AbortSignal): Promise<void> {
  let client: IntercomClient | undefined;
  let unavailable = "No Pi session is connected there";
  try {
    client = await joinBroker(
      { name: `intercom-last@${batch.origin}`, cwd: process.cwd() },
      signal,
    );
  } catch (error) {
    unavailable = errorMessage(error);
  }

  let next = 0;
  let writing = Promise.resolve();
  async function worker(): Promise<void> {
    while (!signal.aborted) {
      const index = next++;
      const item = batch.items[index];
      if (item === undefined) {
        return;
      }
      const reply = await readItem(client, item, unavailable, signal);
      // Serialize writes and wait before taking more work. A blocked channel
      // holds no more replies than the broker allows simultaneously in flight.
      writing = writing.then(() => {
        signal.throwIfAborted();
        return write(replyFrame(index, reply), signal);
      });
      await writing;
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(batch.items.length, MAX_PENDING_LAST_READS) }, worker),
    );
  } finally {
    await client?.disconnect();
  }
}

const request = Promise.withResolvers<Batch>();
const channel = new AbortController();
const eof = new Error("Last-message channel closed");
let received = false;
const stop = (error: unknown) => {
  channel.abort(error);
  request.reject(error);
};
const input = createMessageReader((message) => {
  if (received) {
    throw new Error("Expected only one request on a last-message channel.");
  }
  received = true;
  request.resolve(parseBatch(message));
}, stop);
process.stdin.on("error", stop);
process.stdin.once("end", () => {
  input.finish();
  stop(eof);
});
process.stdin.on("data", (chunk: Buffer) => {
  input(chunk);
  if (received) {
    input.finish();
  }
});
process.stdout.on("error", stop);
try {
  const [, batch] = await Promise.all([write(READ_BATCH_READY, channel.signal), request.promise]);
  channel.signal.throwIfAborted();
  await serve(batch, channel.signal);
} catch (error) {
  if (error !== eof) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
} finally {
  process.stdin.destroy();
}
if (channel.signal.aborted) {
  // An abandoned channel need not drain output that the client stopped reading.
  process.exit(process.exitCode ?? 0);
}
