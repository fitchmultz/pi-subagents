import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { acquireSpawnClaim } from "../../src/pi-intercom/broker/spawn-claim.ts";
import { assertRecord } from "./assertions.ts";

export function fixtureRuntime(): string {
  const runtimeDir = process.env["PI_INTERCOM_RUNTIME_DIR"];
  assert.ok(runtimeDir !== undefined && runtimeDir !== "");
  return runtimeDir;
}

type StatusRequest = (socket: net.Socket, connection: number, close: () => Promise<void>) => void;

interface StatusListener {
  readonly close: () => Promise<void>;
  readonly connections: () => number;
}

interface StatusFixture {
  readonly socketPath: string;
  readonly stalePath: string;
  readonly listen: (onStatus: StatusRequest) => Promise<StatusListener>;
  readonly releaseClaim: () => void;
  readonly close: () => Promise<void>;
}

export function brokerStatusFixture(claim = false): StatusFixture {
  const runtimeDir = fixtureRuntime();
  mkdirSync(runtimeDir, { recursive: true });
  const socketPath = getBrokerSocketPath();
  const stalePath = `${socketPath}.stale`;
  rmSync(socketPath, { force: true });
  rmSync(stalePath, { force: true });
  const sockets = new Set<net.Socket>();
  const closers = new Map<net.Server, () => Promise<void>>();
  const acquired = claim
    ? acquireSpawnClaim(path.join(runtimeDir, "broker.spawn.lock"))
    : undefined;
  if (claim) {
    assert.ok(acquired);
  }
  let released = false;
  const releaseClaim = () => {
    if (acquired !== undefined && !released) {
      released = true;
      acquired();
    }
  };
  const listen = async (onStatus: StatusRequest): Promise<StatusListener> => {
    let connections = 0;
    const server = net.createServer();
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      return closing;
    };
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      connections += 1;
      const current = connections;
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            assertRecord(value);
            if (value["type"] === "broker_status") {
              onStatus(socket, current, close);
            }
          },
          (error) => socket.destroy(error),
        ),
      );
    });
    closers.set(server, close);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    return { close, connections: () => connections };
  };
  const close = async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await Promise.all([...closers.values()].map((closeServer) => closeServer()));
    closers.clear();
    releaseClaim();
    rmSync(socketPath, { force: true });
    rmSync(stalePath, { force: true });
  };
  return { socketPath, stalePath, listen, releaseClaim, close };
}

interface Incumbent {
  readonly pid: number;
  readonly record: string;
  readonly exited: Promise<unknown[]>;
  readonly dispose: () => Promise<void>;
}

export async function startIncumbent(): Promise<Incumbent> {
  const owner = await startBrokerOwner();
  return { ...owner, record: owner.record.replace(/^version .*$/m, "version 0.0.1") };
}

export async function startBrokerOwner(claimPath?: string): Promise<Incumbent> {
  const args = claimPath === undefined ? [] : [claimPath];
  const child = fork(new URL("../fixtures/broker-birth-owner.ts", import.meta.url), args, {
    detached: true,
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = once(child, "exit");
  try {
    const payload: readonly unknown[] = await once(child, "message");
    const record = payload[0];
    assert.ok(typeof record === "string" && child.pid !== undefined);
    return {
      pid: child.pid,
      record,
      exited,
      async dispose(): Promise<void> {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await exited;
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw error;
  }
}
