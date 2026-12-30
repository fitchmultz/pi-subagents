import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export function readBridgeFile(path: string, privateFile: boolean, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) {
      throw new Error("Configuration/TLS file must be a bounded regular file.");
    }
    if (
      privateFile &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1)
    ) {
      throw new Error(
        "Config and TLS key must be owned by the current user with mode 0600 and one link.",
      );
    }
    const maxRead = limit + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(stat.size + 1, 4096), maxRead, 65536);
    while (total < maxRead) {
      const remaining = maxRead - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = readSync(fd, buf, 0, buf.byteLength, null);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > limit) {
      throw new Error("Configuration/TLS file exceeds its size limit.");
    }
    return chunks.length === 1 && chunks[0] !== undefined
      ? chunks[0]
      : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function writeBridgeJson(path: string, value: object): void {
  writeBridgeFile(path, JSON.stringify(value), 0o600);
}

export function writeBridgeFile(path: string, data: string | Buffer, mode: number): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    renamed = true;
    const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (!renamed) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Best-effort cleanup of the temporary file must not mask the primary write or rename error.
      }
    }
  }
}
