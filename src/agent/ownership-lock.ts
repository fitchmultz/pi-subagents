import { addAbortListener } from "node:events";
import { closeSync, constants, fchmodSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasErrorCode, isRecord } from "../shared/unknown.ts";

// Presence means the key is held. Only queued grants, never operation payloads,
// live in the insertion-ordered set.
// Keep per-key Sets until nodejs/node#67608 (aborted requests in locks.query().pending) ships in Node 24.x and 26.x.
type Waiters = Set<() => void>;
const localOperations = new Map<string, Waiters>();
const CREATE_LOCK = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

function validateWindowsLock(directory: string, file: string): void {
  // The profile ACL supplies access isolation; Node has no POSIX uid/mode on Windows.
  if (!lstatSync(directory).isDirectory()) {
    throw new Error(`Unsafe agent ownership directory: ${directory}`);
  }
  try {
    closeSync(openSync(file, CREATE_LOCK, 0o600));
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
    if (!lstatSync(file).isFile()) {
      throw new Error(`Unsafe agent ownership lock: ${file}`, { cause: error });
    }
  }
}

function validatePosixLock(file: string): void {
  try {
    // Closing another descriptor for an already locked inode could release
    // this process's POSIX advisory locks, so only open for exclusive creation.
    const fd = openSync(file, CREATE_LOCK, 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) {
    throw new Error(`Unsafe agent ownership lock: ${file}`);
  }
}

async function acquire(key: string, signal?: AbortSignal): Promise<Waiters> {
  signal?.throwIfAborted();
  const waiters = localOperations.get(key);
  if (!waiters) {
    const queue: Waiters = new Set();
    localOperations.set(key, queue);
    return queue;
  }

  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  const grant = () => resolve(undefined);
  waiters.add(grant);
  const abort =
    signal &&
    addAbortListener(signal, () => {
      if (waiters.delete(grant)) {
        reject(signal.reason);
      }
    });
  try {
    await promise;
    return waiters;
  } finally {
    abort?.[Symbol.dispose]();
  }
}

/** Await this process's prior operation without blocking its native spawn-error delivery. */
export async function serializeLocalOwnership<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const waiters = await acquire(key, signal);
  try {
    // Cancellation can race the handoff. Once started, the operation owns it.
    signal?.throwIfAborted();
    return await operation();
  } finally {
    const next = waiters.values().next().value;
    if (next) {
      waiters.delete(next);
      next();
    } else {
      localOperations.delete(key);
    }
  }
}

/** A stable OS lock serializes ownership changes; its inode is never removed. */
export class OwnershipLock {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    const file = join(directory, "ownership.lock");
    if (process.platform === "win32") {
      validateWindowsLock(directory, file);
    } else {
      validatePosixLock(file);
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      this.db.close();
      if (!isRecord(error) || error["errcode"] !== 5) {
        throw error;
      }
      throw new Error(
        "Agent ownership is changing in another operation; retry after it finishes.",
        {
          cause: error,
        },
      );
    }
  }

  close(): void {
    this.db.close();
  }
}
