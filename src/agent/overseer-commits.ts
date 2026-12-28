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
  { from, tip, distance }: { from: string; tip: string; distance: number },
): Promise<boolean> {
  // Each fast-forward must advance at least one commit. No earlier reflog
  // entries can be part of this range.
  const history = await git(["reflog", "show", `-${distance}`, "--format=%H %gs", ref]);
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

async function firstParentRange(git: ReadGit, from: string, tip: string): Promise<string[]> {
  const range = await git(["rev-list", "--first-parent", "--boundary", `${from}..${tip}`]);
  const commits = range?.trimEnd().split("\n") ?? [];
  // An ancestor reached only via a merge's side branch isn't this checkout's line.
  return commits.pop() === `-${from}` ? commits : [];
}

// A new topic may have no upstream yet. Only a completed rebase directly from
// entry to the fetched commit (no replayed commits) can move its comparison.
async function rebasedRange(
  git: ReadGit,
  from: string,
  { branch, head }: { branch: string; head: string },
  refs: string,
): Promise<string[]> {
  const remotes = refs.split("\n").filter((row) => row.startsWith("refs/remotes/"));
  if (remotes.length === 0) {
    return [];
  }
  const ref = `refs/heads/${branch}`;
  const log = await git(["reflog", "show", "-2", "--format=%H %gs", ref]);
  if (log?.startsWith(`${head} rebase (finish): ${ref} onto ${head}\n${from} `) !== true) {
    return [];
  }
  const commits = await firstParentRange(git, from, head);
  for (const row of remotes) {
    const [remote, tip] = row.split(" ");
    if (
      remote !== undefined &&
      tip === head &&
      commits.length > 0 &&
      (await fastForwarded(git, remote, { from, tip, distance: commits.length }))
    ) {
      return commits;
    }
  }
  return [];
}

async function verifiedRange(
  git: ReadGit,
  from: string,
  { ref, tip, upstream }: { ref: string; tip: string; upstream: string },
): Promise<string[]> {
  const commits = await firstParentRange(git, from, tip);
  if (commits.length === 0) {
    return [];
  }
  const change = { from, tip, distance: commits.length };
  const [merged, fetched] = await Promise.all([
    fastForwarded(git, ref, change),
    fastForwarded(git, upstream, change),
  ]);
  return merged && fetched ? commits : [];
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

export async function trackedAdvances(
  git: ReadGit,
  from: string,
  checkout?: { branch: string; head: string; clean: boolean },
): Promise<ReadonlySet<string>> {
  const local = checkout === undefined ? undefined : `refs/heads/${checkout.branch}`;
  const refs =
    (await git([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(if)%(worktreepath)%(then)%(upstream)%(end)",
      checkout === undefined ? `--contains=${from}` : `--points-at=${checkout.head}`,
      local ?? "refs/heads",
      "refs/remotes",
    ])) ?? "";
  if (checkout !== undefined) {
    const rebased = await rebasedRange(git, from, checkout, refs);
    if (rebased.length > 0 || !checkout.clean) {
      return new Set(rebased);
    }
  }
  const advances = new Set<string>();
  for (const pair of trackingPairs(refs, local)) {
    for (const oid of await verifiedRange(git, from, pair)) {
      advances.add(oid);
    }
  }
  return advances;
}

type SwitchState = { readonly head: string; readonly branch: string | undefined };
type ReflogRow = { readonly commit: string; readonly tree: string; readonly subject: string };
const LOCAL_COMMIT_PREFIXES = [
  "commit:",
  "commit (amend):",
  "commit (cherry-pick):",
  "commit (revert):",
  "cherry-pick:",
  "revert:",
] as const;
const CHECKOUT_PREFIX = "checkout: moving from ";

function reflogRows(log: string): ReflogRow[] | undefined {
  const rows: ReflogRow[] = [];
  for (const line of log.split("\n").filter(Boolean)) {
    const [commit, tree, ...subject] = line.split("\0");
    if (commit === undefined || tree === undefined || subject.length === 0) {
      return;
    }
    rows.push({ commit, tree, subject: subject.join("\0") });
  }
  return rows;
}

const localCommit = (subject: string): boolean =>
  LOCAL_COMMIT_PREFIXES.some((prefix) => subject.startsWith(prefix));

function checkoutSubject(subject: string): { from: string; to: string } | undefined {
  const rest = subject.slice(CHECKOUT_PREFIX.length);
  const separator = rest.indexOf(" to ");
  const to = separator <= 0 ? "" : rest.slice(separator + 4);
  return !subject.startsWith(CHECKOUT_PREFIX) || separator <= 0 || to === ""
    ? undefined
    : { from: rest.slice(0, separator), to };
}

const noOpReset = (rows: readonly ReflogRow[], index: number): boolean =>
  rows[index]?.subject.startsWith("reset:") === true &&
  rows[index + 1]?.commit === rows[index].commit;

function reflogAnchor(rows: readonly ReflogRow[], previous: SwitchState, next: SwitchState) {
  const newIndex = rows.findIndex((row, index) => {
    if (row.commit !== next.head) {
      return false;
    }
    const checkout = checkoutSubject(row.subject);
    if (
      (next.branch !== undefined && checkout !== undefined && checkout.to !== next.branch) ||
      noOpReset(rows, index)
    ) {
      return false;
    }
    if (checkout === undefined) {
      return true;
    }
    const limit = rows.findIndex((candidate, i) => i > index && candidate.commit === previous.head);
    return (
      limit <= index ||
      rows[index + 1]?.commit === next.head ||
      !rows
        .slice(index + 1, limit)
        .some((candidate) => candidate.commit === next.head && localCommit(candidate.subject))
    );
  });
  let oldIndex = rows.findIndex((row, index) => index > newIndex && row.commit === previous.head);
  if (newIndex < 0 || oldIndex < 0) {
    return;
  }
  while (rows[oldIndex + 1]?.commit === previous.head) {
    const checkout = checkoutSubject(rows[oldIndex]?.subject ?? "");
    const advances =
      noOpReset(rows, oldIndex) ||
      (previous.branch === undefined
        ? checkout?.from === previous.head
        : checkout !== undefined && checkout.to !== previous.branch);
    if (!advances) {
      break;
    }
    oldIndex += 1;
  }
  return { newIndex, oldIndex };
}

function checkoutBoundary(
  rows: readonly ReflogRow[],
  { newIndex, oldIndex }: { newIndex: number; oldIndex: number },
  nextBranch: string | undefined,
) {
  let expectedTo = nextBranch;
  for (const [offset, row] of rows.slice(newIndex, oldIndex).entries()) {
    const index = newIndex + offset;
    if (localCommit(row.subject) || noOpReset(rows, index)) {
      if (expectedTo === row.commit) {
        expectedTo = rows[index + 1]?.commit;
      }
      continue;
    }
    const checkout = checkoutSubject(row.subject);
    if (checkout === undefined) {
      return;
    }
    if (checkout.from !== checkout.to) {
      // Leaving detached HEAD names the commit, even if arrival named a ref.
      if (expectedTo !== undefined && checkout.to !== expectedTo && row.commit !== expectedTo) {
        return;
      }
      if (index + 1 >= oldIndex || row.commit !== rows[index + 1]?.commit) {
        return { index, checkout, row };
      }
      expectedTo = checkout.from;
    }
  }
  return;
}

function matchesBoundary(
  rows: readonly ReflogRow[],
  boundary: { index: number; checkout: { from: string; to: string } },
  oldIndex: number,
  previous: SwitchState,
): boolean {
  let expected = boundary.checkout.from;
  for (const [offset, row] of rows.slice(boundary.index + 1, oldIndex).entries()) {
    const index = boundary.index + 1 + offset;
    if (localCommit(row.subject) || noOpReset(rows, index)) {
      const prior = rows[index + 1];
      if (expected === row.commit && prior !== undefined) {
        expected = prior.commit;
      }
      continue;
    }
    const chained = checkoutSubject(row.subject);
    if (chained === undefined || (chained.to !== expected && row.commit !== expected)) {
      return false;
    }
    expected = chained.from;
  }
  return expected === (previous.branch ?? previous.head);
}

export async function switchedLanding(
  git: ReadGit,
  previous: SwitchState,
  next: SwitchState,
): Promise<{ readonly head: string; readonly tree: string } | undefined> {
  const log = await git(["reflog", "show", "--format=%H%x00%T%x00%gs", "HEAD"]);
  const rows = log === undefined ? undefined : reflogRows(log);
  const anchors = rows === undefined ? undefined : reflogAnchor(rows, previous, next);
  if (rows === undefined || anchors === undefined) {
    return;
  }
  const candidate = checkoutBoundary(rows, anchors, next.branch);
  if (candidate === undefined || !matchesBoundary(rows, candidate, anchors.oldIndex, previous)) {
    return;
  }
  const verified = await git(["rev-parse", "--verify", `${candidate.row.commit}^{tree}`]);
  if (verified?.trim() !== candidate.row.tree) {
    return;
  }
  return { head: candidate.row.commit, tree: candidate.row.tree };
}

// A removed checkout may have followed the same fast-forward and committed
// on top of any of its commits. Check every batch against the entire range,
// independent of Git's object enumeration order.
export function checkedCommitBatch(
  advances: ReadonlySet<string>,
  commits: readonly string[],
  history: string,
): { original: string[]; siblings: string[][] } | undefined {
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
    if (
      parent !== undefined &&
      (parent === head || advances.has(parent)) &&
      (oid === undefined || !advances.has(oid))
    ) {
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
