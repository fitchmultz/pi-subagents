import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import type { TestContext } from "node:test";
import { IntercomClient, type IntercomClientOptions } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  encodeFrame,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, record, text } from "./assertions.ts";
import { deferCleanup } from "./cleanup.ts";
import { waitForValue } from "./native-readiness.ts";
import { runNode } from "./pi-intercom-broker.ts";

export interface ConnectPeerOptions {
  readonly requestedId?: string | undefined;
  readonly clientOptions?: IntercomClientOptions | undefined;
  readonly availableSlots?: (() => number) | undefined;
  readonly onError?: ((error: Readonly<Error>) => void) | "ignore" | "fail" | undefined;
  readonly beforeConnect?: ((client: IntercomClient) => void) | undefined;
}

export interface RawBrokerPeer {
  readonly socket: net.Socket;
  readonly frames: Record<string, unknown>[];
  readonly registered: Record<string, unknown> | undefined;
  readonly write: (frame: unknown) => void;
  readonly nextFrame: (timeoutMs?: number) => Promise<Record<string, unknown>>;
  readonly waitForFrame: (
    match: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
}

export interface RawPeerOptions {
  readonly onError?: "ignore" | "fail" | undefined;
  readonly register?: Readonly<Record<string, unknown>> | undefined;
  readonly socketPath?: string | undefined;
}

export interface MockBroker {
  readonly server: net.Server;
  readonly sockets: Set<net.Socket>;
  readonly currentSocket: () => net.Socket | undefined;
  readonly connections: () => number;
}

export interface RemoteCliOptions {
  readonly runtimeDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowExitOne?: boolean | undefined;
}

export function encodedFrames(...messages: readonly unknown[]): Buffer {
  return Buffer.concat(messages.map((message) => encodeFrame(JSON.stringify(message))));
}

export function trackSettlement(promise: Promise<unknown>): {
  readonly settled: () => boolean;
  readonly done: Promise<void>;
} {
  let isSettled = false;
  const done = promise.then(
    () => {
      isSettled = true;
      return;
    },
    () => {
      isSettled = true;
      return;
    },
  );
  return { settled: () => isSettled, done };
}

export async function connectPeer(
  t: TestContext,
  session: Omit<SessionInfo, "id">,
  options: ConnectPeerOptions = {},
): Promise<IntercomClient> {
  const client =
    options.availableSlots === undefined
      ? new IntercomClient(options.clientOptions)
      : new IntercomClient(options.clientOptions, options.availableSlots);
  if (options.onError === "fail") {
    client.on("error", (error: Readonly<Error>) => assert.fail(error.message));
  } else if (options.onError === "ignore") {
    client.on("error", () => undefined);
  } else if (options.onError !== undefined) {
    client.on("error", options.onError);
  }
  options.beforeConnect?.(client);
  deferCleanup(t, () => client.disconnect());
  await client.connect(session, options.requestedId);
  return client;
}

export async function connectRawPeer(
  t: TestContext,
  options: RawPeerOptions = {},
): Promise<RawBrokerPeer> {
  const socket = net.connect(options.socketPath ?? prepareBrokerSocketPath());
  deferCleanup(t, () => {
    socket.destroy();
  });
  if (options.onError === "fail") {
    socket.on("error", (error: Readonly<Error>) => assert.fail(error.message));
  } else {
    socket.on("error", () => undefined);
  }
  const frames: Record<string, unknown>[] = [];
  const events = new EventEmitter();
  let cursor = 0;
  socket.on(
    "data",
    createMessageReader(
      (frame) => {
        frames.push(record(frame));
        events.emit("frame");
      },
      (error) => {
        socket.destroy(error);
      },
    ),
  );
  await once(socket, "connect");
  const nextFrame = async (timeoutMs = 3_000): Promise<Record<string, unknown>> => {
    const index = cursor;
    cursor += 1;
    if (frames.length <= index) {
      const deadline = AbortSignal.timeout(timeoutMs);
      while (frames.length <= index) {
        await once(events, "frame", { signal: deadline });
      }
    }
    const found = frames[index];
    assert.ok(found !== undefined);
    return found;
  };
  const waitForFrame = (
    match: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => waitForValue(() => frames.find(match), timeoutMs);
  const write = (frame: unknown): void => {
    writeMessage(socket, frame);
  };
  let registered: Record<string, unknown> | undefined;
  if (options.register !== undefined) {
    write({ type: "register", ...options.register });
    registered = await nextFrame();
    assert.equal(registered["type"], "registered");
  }
  return { socket, frames, registered, write, nextFrame, waitForFrame };
}

export async function startMockBroker(
  t: TestContext,
  onFrame: (socket: net.Socket, frame: Record<string, unknown>, connectionIndex: number) => void,
): Promise<MockBroker> {
  const sockets = new Set<net.Socket>();
  let latest: net.Socket | undefined;
  let count = 0;
  const server = net.createServer((socket) => {
    count += 1;
    const index = count;
    latest = socket;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.on(
      "data",
      createMessageReader(
        (value) => onFrame(socket, record(value), index),
        (error) => socket.destroy(error),
      ),
    );
  });
  deferCleanup(t, async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  server.listen(prepareBrokerSocketPath());
  await once(server, "listening");
  return {
    server,
    sockets,
    currentSocket: () => latest,
    connections: () => count,
  };
}

export async function runRemoteCli(
  request: Readonly<Record<string, unknown>>,
  options: RemoteCliOptions = {},
): Promise<Record<string, unknown>> {
  const env =
    options.runtimeDir === undefined
      ? process.env
      : { ...process.env, PI_INTERCOM_RUNTIME_DIR: options.runtimeDir };
  const task = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
    env,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
  });
  task.child.stdin?.end(JSON.stringify(request));
  try {
    const { stdout } = await task;
    return json(stdout);
  } catch (error) {
    if (options.allowExitOne === true) {
      const failure = record(error);
      if (failure["code"] === 1) {
        return json(text(failure["stdout"]));
      }
    }
    throw error;
  }
}
