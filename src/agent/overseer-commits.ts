import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

// Bound both rev-list's input and its parent rows independently of repo size.
const BATCH_SIZE = 4096;

export type ReadGit = (args: string[]) => Promise<string | undefined>;

// Committing and pushing also advances both refs. Require Git's fast-forward
// records all the way back to the sampled HEAD, including between snapshots.
async function fastForwarded(
  git: ReadGit,
  ref: string,
  from: string,
  tip: string,
): Promise<boolean> {
  const history = await git(["reflog", "show", "--format=%H %gs", ref]);
  if (history === undefined || !history.startsWith(`${tip} `)) {
    return false;
  }
  const action = ref.startsWith("refs/remotes/")
    ? /^(?:fetch|pull)\b.*: fast-forward$/u
    : /^(?:merge|pull)\b.*: Fast-forward$/u;
  const rows = history.trimEnd().split("\n");
  for (const row of rows) {
    if (row.startsWith(`${from} `)) {
      return true;
    }
    if (!action.test(row.slice(row.indexOf(" ") + 1))) {
      return false;
    }
  }
  // Clone may pack the initial remote-tracking ref without a reflog entry.
  // Git still knows the old value of the first recorded fetch.
  const oldest = await git(["rev-parse", "--verify", `${ref}@{${rows.length}}`]);
  return oldest?.trim() === from;
}

async function onTrackedBranch(
  git: ReadGit,
  from: string,
  to: string,
  tip: string,
): Promise<boolean> {
  if (tip === to) {
    return (await git(["merge-base", "--is-ancestor", from, to])) !== undefined;
  }
  // Don't excuse a lost side-branch commit merely because it was merged.
  const chain = await git(["rev-list", "--first-parent", `${from}..${tip}`]);
  return chain?.split("\n").includes(to) === true;
}

function* trackingPairs(refs: string, local: string | undefined) {
  const rows = refs.split("\n").map((row) => row.split(" "));
  const tips = new Map(rows.map(([ref, tip]) => [ref, tip]));
  for (const [ref, tip, upstream] of rows) {
    if (ref === undefined || tip === undefined || upstream?.startsWith("refs/remotes/") !== true) {
      continue;
    }
    if ((local !== undefined && ref !== local) || tips.get(upstream) !== tip) {
      continue;
    }
    yield { ref, tip, upstream };
  }
}

export async function trackedAdvance(
  git: ReadGit,
  from: string,
  to: string,
  branch?: string,
): Promise<boolean> {
  const local = branch === undefined ? undefined : `refs/heads/${branch}`;
  const refs = await git([
    "for-each-ref",
    "--format=%(refname) %(objectname) %(upstream)",
    local === undefined ? `--contains=${to}` : `--points-at=${to}`,
    local ?? "refs/heads",
    "refs/remotes",
  ]);
  for (const { ref, tip, upstream } of trackingPairs(refs ?? "", local)) {
    const [merged, fetched] = await Promise.all([
      fastForwarded(git, ref, from, tip),
      fastForwarded(git, upstream, from, tip),
    ]);
    if (merged && fetched && (await onTrackedBranch(git, from, to, tip))) {
      return true;
    }
  }
  return false;
}

// After linked checkout removal, a direct successor in the shared object
// database may instead belong to another checkout's tracked fast-forward.
// Any other successor still prevents retirement. Siblings need an amend check.
export async function checkedCommitBatch(
  git: ReadGit,
  commits: readonly string[],
  history: string,
): Promise<{ original: string[]; siblings: string[][] } | undefined> {
  const rows = history
    .trimEnd()
    .split("\n")
    .map((row) => row.split(" "));
  const [head] = commits;
  const original = rows.find(([, oid]) => oid === head);
  if (head === undefined || original === undefined || rows.length !== commits.length) {
    return;
  }
  for (const [, oid, , parent] of rows) {
    if (parent === head && (oid === undefined || !(await trackedAdvance(git, head, oid)))) {
      return;
    }
  }
  const parents = original.slice(3).join(" ");
  const siblings = rows.filter((row) => row !== original && row.slice(3).join(" ") === parents);
  return { original, siblings };
}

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
