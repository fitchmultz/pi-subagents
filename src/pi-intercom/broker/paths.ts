import { hash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hasErrorCode } from "../../shared/unknown.ts";

export const MAX_UNIX_SOCKET_PATH_BYTES = 100;
export const BROKER_SOCKET_NAME = "broker.sock";
const OBSERVATION_SUFFIX = "-agents";
const OBSERVATION_GRACE_MS = 30_000;

export function isOwnedBrokerSocket(socketPath: string): boolean {
  try {
    const stat = fs.lstatSync(socketPath);
    const uid = process.getuid?.();
    return stat.isSocket() && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
}

function defaultRuntimeRoot(): string {
  if (process.platform !== "android") {
    return "/tmp";
  }
  return process.env["PREFIX"] === undefined ? tmpdir() : join(process.env["PREFIX"], "tmp");
}

function runtimeDirectory(socketName: string, sibling = ""): string {
  const configured = process.env["PI_INTERCOM_RUNTIME_DIR"];
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("Intercom requires Unix user IDs and Unix domain sockets.");
  }
  const base = configured ?? join(defaultRuntimeRoot(), `pi-intercom-${uid}`);
  const directory = isAbsolute(base) && sibling !== "" ? `${resolve(base)}${sibling}` : base;
  if (
    !isAbsolute(directory) ||
    directory.includes("\0") ||
    Buffer.byteLength(join(directory, socketName)) > MAX_UNIX_SOCKET_PATH_BYTES
  ) {
    throw new Error("PI_INTERCOM_RUNTIME_DIR must be an absolute short Unix socket directory.");
  }
  return directory;
}

/** A deployment can explicitly opt out of same-user discovery with a private runtime directory. */
export function getBrokerRuntimeDir(): string {
  return runtimeDirectory(BROKER_SOCKET_NAME);
}

/** Read-only child observation endpoints share the runtime policy, not the broker namespace.
 * The endpoint name is a short token digest because the private runtime directory also counts
 * toward the Unix-socket path limit; a full token made nested test/deployment roots overflow. */
export function agentObservationSocketPath(token: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(token)) {
    throw new Error("Invalid actor token.");
  }
  const name = `obs-${hash("sha256", token, "hex").slice(0, 16)}.sock`;
  return join(runtimeDirectory(name, OBSERVATION_SUFFIX), name);
}

async function connectionRefused(path: string): Promise<boolean> {
  const socket = net.connect({ path, signal: AbortSignal.timeout(250) });
  try {
    await once(socket, "connect");
    return false;
  } catch (error) {
    return hasErrorCode(error, "ECONNREFUSED");
  } finally {
    socket.destroy();
  }
}

export async function reapRefusedSocket(path: string, cutoff: number): Promise<void> {
  const before = fs.lstatSync(path, { bigint: true });
  if (!before.isSocket() || Number(before.uid) !== process.getuid?.() || before.mtimeMs >= cutoff) {
    return;
  }
  if (!(await connectionRefused(path))) {
    return;
  }
  // Each launch has a fresh token. Never act on a replacement after the async probe.
  const current = fs.lstatSync(path, { bigint: true });
  if (
    current.dev === before.dev &&
    current.ino === before.ino &&
    current.mtimeNs === before.mtimeNs
  ) {
    fs.unlinkSync(path);
  }
}

/** A killed actor cannot unlink its socket and may never be resumed. */
export async function reapStaleObservationSockets(): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  let directory: string;
  let names: string[];
  try {
    directory = runtimeDirectory("", OBSERVATION_SUFFIX);
    if (ownedDirectoryMode(directory) !== 0o700) {
      return;
    }
    names = await fs.promises.readdir(directory);
  } catch {
    // Observation is optional; never create or repair its namespace on broker startup.
    return;
  }
  const cutoff = Date.now() - OBSERVATION_GRACE_MS;
  for (const name of names) {
    if (!/^obs-[0-9a-f]{16}\.sock$/.test(name)) {
      continue;
    }
    try {
      await reapRefusedSocket(join(directory, name), cutoff);
    } catch {
      // Concurrent removal or an unreadable entry must not block the rest of the sweep.
    }
  }
}

/** Private control socket for one Antigravity Language Server process. */
export function agyControlSocketPath(lsPid: number): string {
  if (!Number.isInteger(lsPid) || lsPid <= 0) {
    throw new Error("Invalid Antigravity Language Server PID.");
  }
  const name = `ls-${lsPid}.sock`;
  return join(runtimeDirectory(name, "-agy"), name);
}

/** Private runtime directory for the shared external-harness hub daemon (Claude Code, Codex). */
export function getHarnessRuntimeDir(): string {
  return runtimeDirectory("hub.sock", "-harness");
}

/** Private control socket for the shared external-harness hub daemon. */
export function harnessControlSocketPath(): string {
  return join(getHarnessRuntimeDir(), "hub.sock");
}

export function getBrokerSocketPath(): string {
  return join(getBrokerRuntimeDir(), BROKER_SOCKET_NAME);
}

function ownedDirectoryMode(directory: string): number {
  const stat = fs.lstatSync(directory);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`Unsafe intercom socket directory: ${directory}`);
  }
  return stat.mode & 0o777;
}

/** Create or verify an owned, non-symlink, private socket directory. */
export function preparePrivateSocketPath(socketPath: string): string {
  const directory = dirname(socketPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (ownedDirectoryMode(directory) !== 0o700) {
    fs.chmodSync(directory, 0o700);
  }
  return socketPath;
}

export function prepareBrokerSocketPath(): string {
  return preparePrivateSocketPath(getBrokerSocketPath());
}
