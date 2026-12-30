import { randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDatabase, privateFile } from "./bridge-storage.ts";
import { isRecord } from "../shared/unknown.ts";

export const WAKE_OWNER_FILE = /^wake-owner-[0-9a-f-]{36}\.lock$/;

/** SQLite's OS lock survives pauses and is released on exit, without PID reuse or stale leases. */
export class WakeOwner {
  readonly name = `wake-owner-${randomUUID()}.lock`;
  private readonly db: DatabaseSync;
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, this.name);
    this.db = privateDatabase(stateDir, this.name).db;
    try {
      this.db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      try {
        this.db.close();
      } finally {
        rmSync(this.path, { force: true });
      }
      throw error;
    }
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      rmSync(this.path, { force: true });
    }
  }
}

export function stoppedWakeOwner(stateDir: string, name: string): boolean {
  if (!WAKE_OWNER_FILE.test(name)) {
    throw new Error("Invalid wake owner.");
  }
  const path = join(stateDir, name);
  try {
    privateFile(path);
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return true;
    }
    throw error;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if (isRecord(error) && error["errcode"] === 5) {
      return false;
    }
    if (isRecord(error) && error["errcode"] === 14) {
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
        return true;
      }
    }
    throw error;
  } finally {
    db?.close();
  }
}
