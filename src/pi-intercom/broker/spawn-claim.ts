import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hasErrorCode } from "../../shared/unknown.ts";
import { isChildProcessZombie } from "../../shared/post-exit-stdio-guard.ts";
import { brokerPidRecord, isBrokerFromPreviousBoot, isBrokerProcessReplaced } from "./pid.ts";

type OwnerState = "live" | "exited" | "uncertain";

const MAX_CLAIM_BYTES = 4096;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;

function openClaim(file: string): number | undefined {
  if (!(O_NOFOLLOW > 0 && O_NONBLOCK > 0) && !lstatSync(file).isFile()) {
    return;
  }
  return openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
}

function readClaim(fd: number): string | undefined {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.size > MAX_CLAIM_BYTES) {
    return;
  }
  const buffer = Buffer.allocUnsafe(MAX_CLAIM_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, null);
    if (count === 0) {
      return buffer.toString("utf8", 0, offset);
    }
    offset += count;
  }
  return;
}

function ownerState(fd: number): OwnerState {
  try {
    const raw = readClaim(fd);
    if (raw === undefined) {
      return "uncertain";
    }
    const lines = raw.split("\n");
    const first = lines[0] ?? "";
    const pid = Number(first);
    if (!/^[1-9]\d*$/.test(first) || !Number.isSafeInteger(pid)) {
      return "uncertain";
    }
    const payload = lines.slice(2).join("\n");
    if (isBrokerFromPreviousBoot(payload)) {
      return "exited";
    }
    process.kill(pid, 0);
    if (isChildProcessZombie(pid)) {
      return "exited";
    }
    return isBrokerProcessReplaced(pid, payload, fstatSync(fd).mtimeMs) ? "exited" : "live";
  } catch (error) {
    return hasErrorCode(error, "ESRCH") ? "exited" : "uncertain";
  }
}

/** True when a live or uncertain process currently owns the startup claim file. */
export function isSpawnClaimActive(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openClaim(file);
  } catch (error) {
    return !hasErrorCode(error, "ENOENT");
  }
  if (fd === undefined) {
    return true;
  }
  try {
    return ownerState(fd) !== "exited";
  } finally {
    closeSync(fd);
  }
}

/** The open descriptor pins the original inode until its own cleanup finishes. */
function removeOwned(file: string, fd: number): boolean {
  try {
    const owned = fstatSync(fd, { bigint: true });
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== owned.dev || current.ino !== owned.ino) {
      return false;
    }
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function reclaimExited(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openClaim(file);
  } catch (error) {
    return hasErrorCode(error, "ENOENT");
  }
  if (fd === undefined) {
    return false;
  }
  try {
    return ownerState(fd) === "exited" && removeOwned(file, fd);
  } finally {
    closeSync(fd);
  }
}

function publishClaim(file: string, fd: number): () => void {
  const release = () => {
    try {
      removeOwned(file, fd);
    } finally {
      closeSync(fd);
    }
  };
  try {
    // Keep legacy PID/timestamp lines; qualified native identity can prove later PID reuse.
    const record = brokerPidRecord();
    const identity = record.slice(record.indexOf("\n") + 1);
    writeFileSync(fd, `${process.pid}\n${Date.now()}\n${identity}`);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** An acquired claim returns its release operation; live or uncertain claims remain untouched. */
export function acquireSpawnClaim(file: string): (() => void) | undefined {
  for (let attempt = 0; attempt < 5; attempt++) {
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
      if (reclaimExited(file)) {
        continue;
      }
      return;
    }
    return publishClaim(file, fd);
  }
  return;
}
