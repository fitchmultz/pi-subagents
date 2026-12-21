import type { ReadGit } from "./overseer-commits.ts";
import type { TreeSnapshot } from "./overseer-diff.ts";

function primaryRemote(
  tracking: string,
  defaults: ReadonlyMap<string, string>,
  remotes: ReadonlyMap<string, string>,
  branch: string,
) {
  const primary =
    tracking.match(/^refs\/remotes\/[^/]+\//u)?.[0] ??
    (defaults.size === 1 ? [...defaults.keys()][0] : undefined) ??
    "refs/remotes/origin/";
  const fallback =
    defaults.get(primary) ?? [`${primary}main`, `${primary}master`].find((ref) => remotes.has(ref));
  return { own: primary + branch, fallback };
}

function remoteRefs(refs: string, branch: string) {
  const local = `refs/heads/${branch}`;
  const remotes = new Map<string, string>();
  const defaults = new Map<string, string>();
  let tracking = "";
  for (const row of refs.trimEnd().split("\n")) {
    const [ref, tip = "", target = "", upstream = ""] = row.split(" ");
    if (ref === local) {
      tracking = upstream;
    } else if (ref?.startsWith("refs/remotes/") === true) {
      if (target === "") {
        remotes.set(ref, tip);
      } else if (ref.endsWith("/HEAD")) {
        defaults.set(ref.slice(0, -4), target);
      }
    }
  }
  return { remotes, tracking, ...primaryRemote(tracking, defaults, remotes, branch) };
}

interface BranchUpdate {
  readonly commit: string;
  readonly action: string;
  readonly parents: readonly string[];
}

function branchUpdate(row: string): BranchUpdate {
  const [commit = "", action = "", parents = ""] = row.split("\0");
  return { commit, action, parents: parents.split(" ") };
}

function mergedRef({ action }: BranchUpdate, remotes: ReadonlyMap<string, string>, own: string) {
  const name = action.match(/^merge (?:refs\/remotes\/)?([^ :]+):/u)?.[1];
  const ref = `refs/remotes/${name ?? ""}`;
  return ref !== own && remotes.has(ref) ? ref : undefined;
}

function restackTarget({ commit, action }: BranchUpdate) {
  return action.startsWith("reset: moving to ")
    ? commit
    : action.match(/^rebase \(finish\): .* onto (\w+)$/u)?.[1];
}

// Prefer a named remote merge or a restack onto an exact remote tip. Never
// infer a base from arbitrary branches containing HEAD.
function restackedOn(
  log: readonly BranchUpdate[],
  { remotes, tracking, own }: ReturnType<typeof remoteRefs>,
): string | undefined {
  for (const row of log) {
    const merged = mergedRef(row, remotes, own);
    if (merged !== undefined) {
      return merged;
    }
    const onto = restackTarget(row);
    if (onto !== undefined) {
      return [...remotes].find(
        ([ref, tip]) => tip === onto && ref !== tracking && ref !== own,
      )?.[0];
    }
  }
  return undefined;
}

function topicSource(refs: ReturnType<typeof remoteRefs>, history: readonly BranchUpdate[]) {
  const { tracking, own, remotes, fallback } = refs;
  if (tracking !== "" && tracking !== own) {
    return tracking;
  }
  const created = history.at(-1)?.action.match(/^branch: Created from (.+)$/u)?.[1];
  const source = `refs/remotes/${created ?? ""}`;
  return remotes.has(source) && source !== own ? source : fallback;
}

async function comparisonRefs(git: ReadGit, branch: string, entry: string) {
  const local = `refs/heads/${branch}`;
  const [raw, history] = await Promise.all([
    git([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(symref) %(upstream)",
      local,
      "refs/remotes",
    ]),
    git(["reflog", "show", "--format=%H%x00%gs%x00%P", local]),
  ]);
  if (raw === undefined) {
    return;
  }
  const refs = remoteRefs(raw, branch);
  const log = history?.trimEnd().split("\n").map(branchUpdate) ?? [];
  const boundary = log.findIndex((row) => row.commit === entry);
  const recent = boundary < 0 ? [] : log.slice(0, boundary);
  const candidates = new Set(
    [restackedOn(recent, refs), topicSource(refs, log)].filter((ref) => ref !== undefined),
  );
  return { refs, recent, candidates };
}

// Remote reflogs are shared across worktrees. A named merge records the
// actual incoming commit even if a sibling pushed it or we later pushed the
// merge itself. A fast-forward moves directly to the incoming commit.
function incorporatedTip(
  ref: string,
  refs: ReturnType<typeof remoteRefs>,
  recent: readonly BranchUpdate[],
) {
  const merge = recent.find((row) => mergedRef(row, refs.remotes, refs.own) === ref);
  if (merge?.action.endsWith(": Fast-forward") === true) {
    return merge.commit;
  }
  return merge?.parents.length === 2 ? merge.parents[1] : undefined;
}

async function comparisonTip(
  git: ReadGit,
  ref: string,
  refs: ReturnType<typeof remoteRefs>,
  recent: readonly BranchUpdate[],
) {
  const remote = refs.remotes.get(ref);
  if (remote === undefined) {
    return ref;
  }
  if (ref !== refs.own) {
    const action = await git(["reflog", "show", "-1", "--format=%gs", ref]);
    const first = recent.findLast((row) => row.commit === remote);
    if (
      action?.trim() !== "update by push" ||
      (first !== undefined && restackTarget(first) === remote)
    ) {
      return remote;
    }
    const incorporated = incorporatedTip(ref, refs, recent);
    if (incorporated !== undefined) {
      return incorporated;
    }
  }
  const tip = await git([
    "reflog",
    "show",
    "-1",
    "--format=%H",
    "--extended-regexp",
    "--grep-reflog=^(fetch|pull)[ :]",
    ref,
  ]);
  return tip === "" ? undefined : tip?.trim();
}

// Tracking a push destination (even under a different branch name) must
// never make the child's own commits disappear.
function publishedLocally(recent: readonly BranchUpdate[], commit: string): boolean {
  return recent.some(
    (row) =>
      row.commit === commit &&
      (/^(?:commit|cherry-pick|revert)\b/u.test(row.action) ||
        (row.action.startsWith("rebase (finish): ") && !row.action.endsWith(` onto ${commit}`))),
  );
}

async function mergeBase(git: ReadGit, tip: string | undefined, head: string) {
  return tip === undefined ? undefined : (await git(["merge-base", "--", tip, head]))?.trim();
}

// Prefer the newest named incorporation. A newer merge may have used an
// object ID or FETCH_HEAD, so also check whether the normal source has
// subsumed that dependency in the history actually reachable from HEAD.
async function incorporatedBase(git: ReadGit, branch: string, entry: string, head: string) {
  const sources = await comparisonRefs(git, branch, entry);
  if (sources === undefined) {
    return;
  }
  let base: TreeSnapshot["base"];
  for (const ref of sources.candidates) {
    const tip = await comparisonTip(git, ref, sources.refs, sources.recent);
    const commit = await mergeBase(git, tip, head);
    if (commit === undefined || commit === entry || publishedLocally(sources.recent, commit)) {
      continue;
    }
    if (
      base === undefined ||
      (commit !== base.commit &&
        (await git(["merge-base", "--is-ancestor", base.commit, commit])) !== undefined)
    ) {
      base = { ref, commit };
    }
  }
  return base;
}

/** Only adopt upstream history actually incorporated since worktree entry. */
async function incorporatedUpstream(git: ReadGit, branch: string, entry: string, head: string) {
  const base = await incorporatedBase(git, branch, entry, head);
  if (base === undefined) {
    return;
  }
  const { ref, commit } = base;
  const fork = (await git(["merge-base", entry, commit]))?.trim();
  return fork !== undefined && fork !== commit ? { ref, commit, fork } : undefined;
}

// Carry entry edits or a prior approval across an upstream update without
// applying anything to the checkout. On conflict review the whole new patch.
async function transplantTree(
  git: ReadGit,
  from: string,
  tree: string,
  onto: string,
): Promise<string> {
  if (from === tree) {
    return onto;
  }
  const result = await git(["merge-tree", "--write-tree", `--merge-base=${from}`, tree, onto]);
  return result?.trim() ?? onto;
}

export async function carryChanges(
  git: ReadGit,
  from: TreeSnapshot,
  previous: TreeSnapshot,
  onto: TreeSnapshot,
): Promise<TreeSnapshot> {
  if (from.tree === undefined || previous.tree === undefined || onto.tree === undefined) {
    return onto;
  }
  return { ...previous, tree: await transplantTree(git, from.tree, previous.tree, onto.tree) };
}

async function stillIncorporated(
  git: ReadGit,
  previous: string | undefined,
  head: string,
  candidate: string | undefined,
) {
  return (
    previous !== undefined &&
    (await git(["merge-base", "--is-ancestor", previous, head])) !== undefined &&
    (candidate === undefined ||
      (await git(["merge-base", "--is-ancestor", candidate, previous])) !== undefined)
  );
}

export async function upstreamBaseline(
  git: ReadGit,
  { entry, start }: { entry: TreeSnapshot; start: TreeSnapshot },
  { branch, initial, head }: { branch: string; initial: string; head: string },
): Promise<TreeSnapshot> {
  const upstream = await incorporatedUpstream(git, branch, initial, head);
  const previous = start === entry ? undefined : start.base?.commit;
  if (upstream?.commit === previous) {
    return start;
  }
  // A sibling can delete its remote branch after we observed the restack.
  // Keep the incorporated base while it still belongs to this history.
  if (await stillIncorporated(git, previous, head, upstream?.commit)) {
    return start;
  }
  if (upstream === undefined) {
    return entry;
  }
  const { ref, commit, fork } = upstream;
  const base = { ...entry, base: { ref, commit }, tree: commit };
  if (entry.clean === true && fork === initial) {
    return base;
  }
  const projected = await carryChanges(git, { ...entry, tree: fork }, entry, base);
  return { ...base, tree: projected.tree };
}
