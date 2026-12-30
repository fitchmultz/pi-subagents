import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync, type StatementResultingChanges } from "node:sqlite";
import { isRecord } from "../shared/unknown.ts";
import { label } from "./bridge-protocol.ts";

export function stateDirectory(value: unknown): string | undefined {
  if (value === undefined) {
    return;
  }
  const path = label(value, "stateDir", 4096);
  if (!isAbsolute(path)) {
    throw new Error("stateDir must be an absolute owned directory with mode 0700, not a symlink.");
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("stateDir must be an absolute owned directory with mode 0700, not a symlink.");
  }
  return realpathSync(path);
}

export function privateFile(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1
    ) {
      throw new Error("Storage files must be owned regular files with mode 0600 and one link.");
    }
  } finally {
    closeSync(fd);
  }
}

interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

function unlinkIfSameFile(path: string, identity: FileIdentity): void {
  try {
    const stat = lstatSync(path);
    if (stat.dev === identity.dev && stat.ino === identity.ino) {
      unlinkSync(path);
    }
  } catch {
    // Cleanup of a newly created database file must not mask the primary error.
  }
}

function createDatabaseFile(path: string): FileIdentity | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (isRecord(error) && error["code"] === "EEXIST") {
      return undefined;
    }
    throw error;
  }
  let identity: FileIdentity | undefined;
  try {
    try {
      const stat = fstatSync(fd);
      identity = { dev: stat.dev, ino: stat.ino };
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (identity !== undefined) {
      unlinkIfSameFile(path, identity);
    }
    throw error;
  }
  return identity;
}

function validateSidecars(path: string): void {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      privateFile(`${path}${suffix}`);
    } catch (error) {
      if (isRecord(error) && error["code"] === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
}

/** Native SQLite FULL commits own durability; never replace an unreadable existing database. */
export function privateDatabase(
  stateDir: string,
  name: string,
): { readonly db: DatabaseSync; readonly created: boolean } {
  const dir = stateDirectory(stateDir);
  if (dir === undefined) {
    throw new Error("stateDir must be an absolute owned directory with mode 0700, not a symlink.");
  }
  const path = join(dir, name);
  const createdFile = createDatabaseFile(path);
  let db: DatabaseSync | undefined;
  try {
    privateFile(path);
    validateSidecars(path);
    db = new DatabaseSync(path, { enableDoubleQuotedStringLiterals: false });
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      PRAGMA cache_size=-1024; PRAGMA busy_timeout=1000;`);
    return { db, created: createdFile !== undefined };
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Primary error takes precedence over close cleanup.
    }
    if (createdFile !== undefined) {
      unlinkIfSameFile(path, createdFile);
    }
    throw error;
  }
}

/** Consumes a `SQLTagStore.run` result so side-effecting tagged statements satisfy `no-unused-expressions`. */
export function runSql(result: StatementResultingChanges): number | bigint {
  return result.changes;
}
