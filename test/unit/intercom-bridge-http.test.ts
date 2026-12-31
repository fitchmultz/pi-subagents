import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { test as nodeTest } from "node:test";
import { body, reply } from "../../src/pi-intercom/bridge-http.ts";

nodeTest(
  "bridge accepts multichunk UTF-8 JSON and responds with the exact byte length",
  async (t) => {
    const firstChunk = Promise.withResolvers<null>();
    let received: unknown;
    const server = createServer((req, res) => {
      req.once("data", () => firstChunk.resolve(null));
      void body(req, new AbortController().signal).then(
        (parsed) => {
          received = parsed;
          reply(res, "req-utf8", 200, { ok: true, greeting: "café 🚀" });
        },
        (error: unknown) => res.destroy(error instanceof Error ? error : new Error(String(error))),
      );
    });
    server.listen(0, "127.0.0.1");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const response = Promise.withResolvers<{
      status: number | undefined;
      length: string | undefined;
      bytes: Buffer;
    }>();
    const req = request(
      {
        host: "127.0.0.1",
        port: address.port,
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", response.reject);
        res.once("end", () =>
          response.resolve({
            status: res.statusCode,
            length: res.headers["content-length"],
            bytes: Buffer.concat(chunks),
          }),
        );
      },
    );
    t.after(() => {
      req.destroy();
    });
    req.once("error", (error) => {
      response.reject(error);
      firstChunk.resolve(null);
    });
    const utf8 = Buffer.from('{"text":"héllo 🌍"}');
    const split = utf8.indexOf(Buffer.from("🌍")) + 1;
    req.write(utf8.subarray(0, split));
    await firstChunk.promise;
    req.end(utf8.subarray(split));
    const result = await response.promise;
    assert.equal(result.status, 200);
    assert.equal(Number(result.length), result.bytes.length);
    assert.deepEqual(JSON.parse(result.bytes.toString("utf8")), {
      ok: true,
      greeting: "café 🚀",
      requestId: "req-utf8",
    });
    assert.deepEqual(received, { text: "héllo 🌍" });
  },
);
