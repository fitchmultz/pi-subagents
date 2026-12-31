import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { Socket } from "node:net";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";

function frame(json: string): Buffer {
  const payload = Buffer.from(json);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

nodeTest(
  "framing preserves split headers, UTF-8 and coalesced messages up to the exact limit",
  () => {
    const small = { text: "日本語 🦄" };
    const maximum = { text: "x".repeat(MAX_FRAME_SIZE_BYTES - 11) };
    for (const [message, chunkSize] of [
      [small, 1],
      [maximum, 1024],
      [maximum, 4096],
      [maximum, 65536],
    ] as const) {
      const messages: unknown[] = [];
      const errors: Error[] = [];
      const reader = createMessageReader(
        (value) => {
          messages.push(value);
        },
        (error) => {
          errors.push(error);
        },
      );
      const wire = Buffer.concat([frame(JSON.stringify(message)), frame('{"after":true}')]);
      for (let offset = 0; offset < wire.length; offset += chunkSize) {
        reader(wire.subarray(offset, offset + chunkSize));
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(messages, [message, { after: true }]);
    }
  },
);

const oversizedHeader = Buffer.alloc(4);
oversizedHeader.writeUInt32BE(MAX_FRAME_SIZE_BYTES + 1);
for (const [label, invalid, expected] of [
  ["oversized length without payload", oversizedHeader, /frame too large/u],
  ["invalid JSON", frame("{"), /Failed to parse intercom message/u],
  ["handler rejection", frame('"throw"'), /Failed to handle intercom message/u],
  ["empty JSON payload", frame(""), /Failed to parse intercom message/u],
] as const) {
  nodeTest(`framing reports ${label} once and stops reading`, () => {
    const errors: Error[] = [];
    const messages: unknown[] = [];
    const reader = createMessageReader(
      (message) => {
        if (message === "throw") {
          throw new Error("handler failure");
        }
        messages.push(message);
      },
      (error) => {
        errors.push(error);
      },
    );
    reader(invalid.subarray(0, 2));
    reader(
      invalid === oversizedHeader
        ? invalid.subarray(2)
        : Buffer.concat([invalid.subarray(2), frame('{"retained":true}')]),
    );
    assert.match(errors[0]?.message ?? "", expected);
    reader(Buffer.alloc(0));
    reader(frame('{"fresh":true}'));
    assert.deepEqual(messages, []);
    assert.equal(errors.length, 1);
  });
}

nodeTest("framing validates and writes the same single JSON encoding", (t) => {
  const socket = new Socket();
  const writes: unknown[] = [];
  t.mock.method(socket, "write", (chunk: unknown) => {
    writes.push(chunk);
    return true;
  });
  let encodings = 0;
  writeMessage(socket, {
    toJSON() {
      encodings++;
      return { text: encodings === 1 ? "one encoding" : "x".repeat(MAX_FRAME_SIZE_BYTES) };
    },
  });
  assert.equal(encodings, 1);
  assert.deepEqual(writes, [frame('{"text":"one encoding"}')]);
  for (const text of [
    "x".repeat(MAX_FRAME_SIZE_BYTES + 1),
    "日".repeat(MAX_FRAME_SIZE_BYTES / 2),
  ]) {
    assert.throws(() => writeMessage(socket, { text }), /message too large/u);
  }
  assert.equal(writes.length, 1);
});
