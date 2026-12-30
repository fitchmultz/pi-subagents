import { closeSync, constants, fstatSync, openSync, renameSync, writeSync } from "node:fs";
import { hasErrorCode } from "../shared/unknown.ts";

export const AUDIT_GENERATION_BYTES = 8 * 1024 * 1024;

interface Generation {
  readonly fd: number;
  size: number;
}

function openGeneration(path: string): Generation {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1
    ) {
      throw new Error("The audit file must be an owned regular file with mode 0600 and one link.");
    }
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Appends audit lines to one private file and keeps the previous generation at `PATH.1`. */
export class AuditFile {
  private readonly path: string;
  private current: Generation;
  private needsLineBreak = false;

  constructor(path: string) {
    this.path = path;
    this.current = openGeneration(path);
  }

  /** Returns false when the line could not be written. */
  write(line: string): boolean {
    let data = Buffer.from(this.needsLineBreak ? `\n${line}` : line);
    if (this.current.size > 0 && this.current.size + data.byteLength > AUDIT_GENERATION_BYTES) {
      const previous = this.current;
      this.rotate();
      if (this.current !== previous && this.needsLineBreak) {
        this.needsLineBreak = false;
        data = data.subarray(1);
      }
    }
    let offset = 0;
    try {
      while (offset < data.byteLength) {
        const written = writeSync(this.current.fd, data, offset, data.byteLength - offset);
        if (written <= 0) {
          throw new Error("Short write to audit file.");
        }
        offset += written;
      }
    } catch {
      this.current.size += offset;
      if (offset > 0) {
        this.needsLineBreak = data[offset - 1] !== 0x0a;
      }
      return false;
    }
    this.needsLineBreak = false;
    this.current.size += data.byteLength;
    return true;
  }

  private rotate(): void {
    try {
      renameSync(this.path, `${this.path}.1`);
    } catch (error) {
      // A file someone already moved away needs only a fresh generation.
      if (!hasErrorCode(error, "ENOENT")) {
        return;
      }
    }
    try {
      const next = openGeneration(this.path);
      closeSync(this.current.fd);
      this.current = next;
    } catch {
      // Keep appending to the current descriptor; the next line retries the rotation.
    }
  }
}
