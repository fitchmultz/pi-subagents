import assert from "node:assert/strict";
import { once } from "node:events";
import { resolve } from "node:path";
import type { Envelope } from "../../src/pi-intercom/bridge-mailbox.ts";
import type { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { normalizeMessage, normalizeSessionInfo } from "../../src/pi-intercom/types.ts";
import type { UnknownRecord } from "../../src/shared/unknown.ts";
import { record, records } from "./assertions.ts";

export function envelope(value: unknown): Envelope {
  const input = record(value);
  const from = normalizeSessionInfo(input["from"]);
  const message = normalizeMessage(input["message"]);
  assert.ok(from, "Expected broker sender metadata");
  assert.ok(message, "Expected broker message");
  return { from, message };
}

export function messages(body: UnknownRecord): Envelope[] {
  return records(body["messages"]).map(envelope);
}

export function firstMessage(body: UnknownRecord): Envelope {
  const [first] = messages(body);
  assert.ok(first !== undefined, "expected one inbox message");
  return first;
}

export const repo = resolve(import.meta.dirname, "../..");

export function nextMessage(client: Readonly<IntercomClient>): Promise<Envelope> {
  return once(client, "message").then((args: readonly unknown[]) =>
    envelope({ from: args[0], message: args[1] }),
  );
}
