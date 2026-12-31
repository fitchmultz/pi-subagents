import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import net from "node:net";
import { PassThrough } from "node:stream";
import { test as nodeIt } from "node:test";
import { TLSSocket } from "node:tls";
import { Handshakes } from "../../src/pi-intercom/bridge-admission.ts";

nodeIt("TLS admission tracks wrapped sockets separately even when addresses match", (t) => {
  const handshakes = new Handshakes();
  const logs: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  const stdoutMock = t.mock.method(
    process.stdout,
    "write",
    (chunk: string | Uint8Array): boolean => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (text.startsWith('{"timestamp":')) {
        logs.push(text);
        return true;
      }
      return originalWrite(chunk);
    },
  );
  try {
    const makeRaw = (port: number, bytesRead: number): net.Socket => {
      const raw = new net.Socket();
      Object.defineProperties(raw, {
        remoteAddress: { value: "127.0.0.1", configurable: true },
        remotePort: { value: port, configurable: true },
        bytesRead: { value: bytesRead, configurable: true },
      });
      t.after(() => raw.destroy());
      return raw;
    };

    // Wrapped TLSSocket matches raw Socket on failed() and prevents duplicate close log.
    const raw1 = makeRaw(55001, 64);
    const tls1 = new TLSSocket(raw1);
    t.after(() => tls1.destroy());
    handshakes.opened(raw1);
    handshakes.failed(Object.assign(new Error("bad cert"), { code: "ERR_TLS_CERT" }), tls1);
    raw1.emit("close");
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /"remote":"127\.0\.0\.1:55001"/);
    assert.match(logs[0] ?? "", /"reason":"ERR_TLS_CERT"/);

    // Wrapped TLSSocket matches raw Socket on decided() and suppresses handshake-close log.
    const raw2 = makeRaw(55002, 128);
    const tls2 = new TLSSocket(raw2);
    t.after(() => tls2.destroy());
    handshakes.opened(raw2);
    assert.equal(handshakes.decided(tls2), "127.0.0.1:55002");
    raw2.emit("close");
    assert.equal(logs.length, 1);

    // Two distinct sockets with the same address:port do not evict each other.
    const rawA = makeRaw(55003, 32);
    const rawB = makeRaw(55003, 32);
    const tlsA = new TLSSocket(rawA);
    const tlsB = new TLSSocket(rawB);
    t.after(() => {
      tlsA.destroy();
      tlsB.destroy();
    });
    handshakes.opened(rawA);
    handshakes.opened(rawB);
    assert.equal(handshakes.decided(tlsA), "127.0.0.1:55003");
    handshakes.failed(Object.assign(new Error("second fail"), { code: "ERR_SECOND" }), tlsB);
    assert.equal(logs.length, 2);
    assert.match(logs[1] ?? "", /"reason":"ERR_SECOND"/);
  } finally {
    stdoutMock.mock.restore();
  }
});

nodeIt("a socket closed after admission resets cannot evict its replacement", (t) => {
  const handshakes = new Handshakes();
  const logs: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  const stdoutMock = t.mock.method(
    process.stdout,
    "write",
    (chunk: string | Uint8Array): boolean => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (text.startsWith('{"timestamp":')) {
        logs.push(text);
        return true;
      }
      return originalWrite(chunk);
    },
  );
  try {
    const fakeSocket = (bytesRead: number): TLSSocket => {
      const socket = new TLSSocket(new PassThrough());
      Object.defineProperties(socket, {
        remoteAddress: { value: "127.0.0.1", configurable: true },
        remotePort: { value: 54321, configurable: true },
        bytesRead: { value: bytesRead, configurable: true },
      });
      t.after(() => socket.destroy());
      return socket;
    };

    const oldSocket = fakeSocket(128);
    handshakes.opened(oldSocket);
    handshakes.clear();
    const newSocket = fakeSocket(64);
    handshakes.opened(newSocket);

    // Deferred close from pre-clear socket must not log or evict newSocket.
    oldSocket.emit("close");
    assert.equal(logs.length, 0);

    // Replacement socket is still tracked, so failed() records its rejection.
    handshakes.failed(Object.assign(new Error("tls fail"), { code: "ERR_TLS_TEST" }), newSocket);
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /"reason":"ERR_TLS_TEST"/);
  } finally {
    stdoutMock.mock.restore();
  }
});
