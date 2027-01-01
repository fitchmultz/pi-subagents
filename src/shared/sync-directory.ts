import { closeSync, constants, fsyncSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

/** Flush the directory entry after publication, not just the inode carrying its data. */
export function syncParentDirectory(file: string): void {
  if (constants.O_DIRECTORY > 0) {
    const fd = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export async function syncParentDirectoryAsync(file: string): Promise<void> {
  if (constants.O_DIRECTORY > 0) {
    await using directory = await open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    await directory.sync();
  }
}
