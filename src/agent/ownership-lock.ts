import { addAbortListener } from "node:events";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasErrorCode, isRecord } from "../shared/unknown.ts";

const localOperations = new Map<string, Promise<void>>();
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
    closeSync(openSync(file, CREATE_LOCK, 0o600));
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

/** Await this process's prior operation without blocking its native spawn-error delivery. */
export async function serializeLocalOwnership<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const previous = localOperations.get(key) ?? Promise.resolve();
  // Cancellation releases the caller, never the next slot. Once started, the
  // operation owns cancellation, including its durable admission boundary.
  const caller = Promise.withResolvers<T>();
  const abort = signal && addAbortListener(signal, () => caller.reject(signal.reason));
  const run = async (): Promise<void> => {
    abort?.[Symbol.dispose]();
    try {
      if (signal?.aborted !== true) {
        caller.resolve(await operation());
      }
    } catch (error) {
      caller.reject(error);
    } finally {
      if (localOperations.get(key) === slot) {
        localOperations.delete(key);
      }
    }
  };
  const slot = previous.then(run);
  localOperations.set(key, slot);
  return caller.promise;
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
      if (!isRecord(error) || error.errcode !== 5) {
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
