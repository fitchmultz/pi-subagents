import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname } from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";

export const AUDIT_GENERATION_BYTES = 8 * 1024 * 1024;

interface Generation {
  readonly fd: number;
  size: number;
}

const ALIAS_ERROR =
  "The audit file must not alias a bridge configuration, TLS, or wake credential file.";

function assertFileNotAliased(
  file: { readonly dev: number; readonly ino: number },
  protectedPaths: readonly string[],
): void {
  for (const protectedPath of protectedPaths) {
    const stat = lstatSync(protectedPath, { throwIfNoEntry: false });
    if (stat !== undefined && stat.dev === file.dev && stat.ino === file.ino) {
      throw new Error(ALIAS_ERROR);
    }
  }
}

function sameParentDirectory(leftPath: string, rightPath: string): boolean {
  const leftDir = statSync(dirname(leftPath), { throwIfNoEntry: false });
  const rightDir = statSync(dirname(rightPath), { throwIfNoEntry: false });
  return (
    leftDir !== undefined &&
    rightDir !== undefined &&
    leftDir.dev === rightDir.dev &&
    leftDir.ino === rightDir.ino
  );
}

function assertRotationTargetNotAliased(path: string, protectedPaths: readonly string[]): void {
  const backupPath = `${path}.1`;
  const backupStat = lstatSync(backupPath, { throwIfNoEntry: false });
  if (backupStat !== undefined) {
    assertFileNotAliased(backupStat, protectedPaths);
  }
  const backupBase = basename(backupPath);
  for (const protectedPath of protectedPaths) {
    if (basename(protectedPath) === backupBase && sameParentDirectory(backupPath, protectedPath)) {
      throw new Error(ALIAS_ERROR);
    }
  }
}

function unlinkIfSameFile(
  path: string,
  file: { readonly dev: number; readonly ino: number },
): void {
  try {
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (current !== undefined && current.dev === file.dev && current.ino === file.ino) {
      unlinkSync(path);
    }
  } catch {
    // Cleanup of a newly created audit file must not mask the primary error.
  }
}

function openGeneration(path: string, protectedPaths: readonly string[]): Generation {
  let fd: number;
  let created = false;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    created = true;
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  }
  let stat: Stats | undefined;
  try {
    if (created) {
      fchmodSync(fd, 0o600);
    }
    stat = fstatSync(fd);
    assertFileNotAliased(stat, protectedPaths);
    assertRotationTargetNotAliased(path, protectedPaths);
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
    if (created && stat === undefined) {
      try {
        stat = fstatSync(fd);
      } catch {
        // Proceed to close fd and rethrow the primary error.
      }
    }
    closeSync(fd);
    if (created && stat !== undefined) {
      unlinkIfSameFile(path, stat);
    }
    throw error;
  }
}

/** Appends audit lines to one private file and keeps the previous generation at `PATH.1`. */
export class AuditFile {
  private readonly path: string;
  private protectedPaths: readonly string[];
  private current: Generation | undefined;
  private disposed = false;
  private needsLineBreak = false;

  constructor(path: string, protectedPaths: readonly string[] = []) {
    this.path = path;
    this.protectedPaths = [...protectedPaths];
    this.current = openGeneration(path, this.protectedPaths);
  }

  /** True while writes and rotations are suspended after detecting a protected path alias. */
  get suspended(): boolean {
    return this.current === undefined;
  }

  [Symbol.dispose](): void {
    this.disposed = true;
    this.suspend();
  }

  private suspend(): void {
    const current = this.current;
    if (current === undefined) {
      return;
    }
    this.current = undefined;
    this.needsLineBreak = false;
    try {
      closeSync(current.fd);
    } catch {
      // Suspension takes precedence over descriptor close cleanup.
    }
  }

  /** Verifies that the active audit file does not alias any protected configuration path. */
  assertNotAliased(protectedPaths: readonly string[], commit = true): void {
    if (this.disposed) {
      throw new Error("Audit file is closed.");
    }
    if (this.current !== undefined) {
      try {
        assertFileNotAliased(fstatSync(this.current.fd), protectedPaths);
        const currentPath = lstatSync(this.path, { throwIfNoEntry: false });
        if (currentPath !== undefined) {
          assertFileNotAliased(currentPath, protectedPaths);
        }
        assertRotationTargetNotAliased(this.path, protectedPaths);
      } catch (error) {
        this.suspend();
        throw error;
      }
      if (commit) {
        this.protectedPaths = [...protectedPaths];
      }
      return;
    }
    if (!commit) {
      return;
    }
    // Reopen only once an accepted reload supplies safe non-aliasing protected paths.
    this.current = openGeneration(this.path, protectedPaths);
    this.protectedPaths = [...protectedPaths];
    this.needsLineBreak = false;
  }

  /** Returns false when the line could not be written. */
  write(line: string): boolean {
    let current = this.current;
    if (current === undefined) {
      return false;
    }
    let data = Buffer.from(this.needsLineBreak ? `\n${line}` : line);
    if (current.size > 0 && current.size + data.byteLength > AUDIT_GENERATION_BYTES) {
      const previous = current;
      this.rotate();
      current = this.current;
      if (current === undefined) {
        return false;
      }
      if (current !== previous && this.needsLineBreak) {
        this.needsLineBreak = false;
        data = data.subarray(1);
      }
    }
    let offset = 0;
    try {
      while (offset < data.byteLength) {
        const written = writeSync(current.fd, data, offset, data.byteLength - offset);
        if (written <= 0) {
          throw new Error("Short write to audit file.");
        }
        offset += written;
      }
    } catch {
      current.size += offset;
      if (offset > 0) {
        this.needsLineBreak = data[offset - 1] !== 0x0a;
      }
      return false;
    }
    this.needsLineBreak = false;
    current.size += data.byteLength;
    return true;
  }

  private rotate(): void {
    const current = this.current;
    if (current === undefined) {
      return;
    }
    try {
      const existing = lstatSync(this.path, { throwIfNoEntry: false });
      if (existing !== undefined) {
        assertFileNotAliased(existing, this.protectedPaths);
      }
      assertRotationTargetNotAliased(this.path, this.protectedPaths);
      renameSync(this.path, `${this.path}.1`);
    } catch (error) {
      // A file someone already moved away needs only a fresh generation.
      if (!hasErrorCode(error, "ENOENT")) {
        return;
      }
    }
    try {
      this.current = openGeneration(this.path, this.protectedPaths);
    } catch {
      // Keep appending to the current descriptor; the next line retries the rotation.
      return;
    }
    try {
      closeSync(current.fd);
    } catch {
      // The new generation owns all subsequent writes. Never retry a failed close.
    }
  }
}
