import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

// Bound both rev-list's input and its parent rows independently of repo size.
const BATCH_SIZE = 4096;

async function* commitIds(stdout: Readable): AsyncGenerator<string> {
  let partial = "";
  for await (const chunk of stdout) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error("Unexpected Git inventory output");
    }
    const data = partial + chunk.toString("ascii");
    const end = data.lastIndexOf("\n") + 1;
    partial = data.slice(end);
    for (const match of data.slice(0, end).matchAll(/^commit ([0-9a-f]+)$/gmu)) {
      if (match[1] !== undefined) {
        yield match[1];
      }
    }
  }
  if (partial !== "") {
    throw new Error("Incomplete Git inventory");
  }
}

/** A deleted branch or detached checkout can leave commits outside every ref
 * and reflog. Discard blobs and trees as Git writes them, with backpressure
 * while each batch is reviewed. Include HEAD in each comparison. */
async function* commitBatches(
  common: string,
  head: string,
  signal: AbortSignal,
): AsyncGenerator<string[]> {
  signal.throwIfAborted();
  const args = [
    `--git-dir=${common}`,
    "cat-file",
    "--batch-all-objects",
    "--unordered",
    "--batch-check=%(objecttype) %(objectname)",
  ];
  const child = spawn("git", args, {
    cwd: common,
    signal,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  try {
    let found = false;
    let batch = [head];
    for await (const oid of commitIds(child.stdout)) {
      if (oid === head) {
        found = true;
        continue;
      }
      batch.push(oid);
      if (batch.length === BATCH_SIZE) {
        yield batch;
        batch = [head];
      }
    }
    if (!(await exited) || !found) {
      throw new Error("Git could not enumerate the captured history");
    }
    if (batch.length > 1) {
      yield batch;
    }
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
  }
}

export async function unchangedHistory(
  common: string,
  head: string,
  signal: AbortSignal,
  verifyBatch: (commits: readonly string[]) => Promise<boolean>,
): Promise<boolean> {
  try {
    for await (const commits of commitBatches(common, head, signal)) {
      if (!(await verifyBatch(commits))) {
        return false;
      }
    }
    signal.throwIfAborted();
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
