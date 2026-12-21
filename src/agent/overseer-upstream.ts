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

function mergedRef(row: string, remotes: ReadonlyMap<string, string>, own: string) {
  const name = row.match(/^\w+ merge (?:refs\/remotes\/)?([^ :]+):/u)?.[1];
  const ref = `refs/remotes/${name ?? ""}`;
  return ref !== own && remotes.has(ref) ? ref : undefined;
}

// Prefer a named remote merge or a restack onto an exact remote tip. Never
// infer a base from arbitrary branches containing HEAD.
function restackedOn(
  log: readonly string[],
  { remotes, tracking, own }: ReturnType<typeof remoteRefs>,
): string | undefined {
  for (const row of log) {
    const merged = mergedRef(row, remotes, own);
    if (merged !== undefined) {
      return merged;
    }
    const onto =
      row.match(/^(\w+) reset: moving to /u)?.[1] ??
      row.match(/ rebase \(finish\): .* onto (\w+)$/u)?.[1];
    if (onto !== undefined) {
      return [...remotes].find(
        ([ref, tip]) => tip === onto && ref !== tracking && ref !== own,
      )?.[0];
    }
  }
  return undefined;
}

function topicSource(refs: ReturnType<typeof remoteRefs>, history: readonly string[]) {
  const { tracking, own, remotes, fallback } = refs;
  if (tracking !== "" && tracking !== own) {
    return tracking;
  }
  const created = history.at(-1)?.match(/ branch: Created from (.+)$/u)?.[1];
  const source = `refs/remotes/${created ?? ""}`;
  return remotes.has(source) && source !== own ? source : fallback;
}

async function comparisonRef(git: ReadGit, branch: string, entry: string) {
  const local = `refs/heads/${branch}`;
  const [raw, history] = await Promise.all([
    git([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(symref) %(upstream)",
      local,
      "refs/remotes",
    ]),
    git(["reflog", "show", "--format=%H %gs", local]),
  ]);
  if (raw === undefined) {
    return;
  }
  const refs = remoteRefs(raw, branch);
  const log = history?.trimEnd().split("\n") ?? [];
  const boundary = log.findIndex((row) => row.startsWith(`${entry} `));
  const recent = boundary < 0 ? [] : log.slice(0, boundary);
  const ref = restackedOn(recent, refs) ?? topicSource(refs, log);
  if (ref === undefined) {
    return;
  }
  const tip = ref === refs.own ? await fetchedTip(git, ref) : ref;
  return tip === undefined ? undefined : { ref, recent, tip };
}

// A direct checkout can fetch, merge and push between snapshots. Use the
// fetched tip rather than the push that subsequently moved the same ref.
async function fetchedTip(git: ReadGit, ref: string) {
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
function publishedLocally(recent: readonly string[], commit: string): boolean {
  return recent.some(
    (row) =>
      row.startsWith(`${commit} `) &&
      (/^\w+ (?:commit|cherry-pick|revert)\b/u.test(row) ||
        (row.includes(" rebase (finish): ") && !row.endsWith(` onto ${commit}`))),
  );
}

/** Only adopt upstream history actually incorporated since worktree entry. */
async function incorporatedUpstream(git: ReadGit, branch: string, entry: string, head: string) {
  const source = await comparisonRef(git, branch, entry);
  if (source === undefined) {
    return;
  }
  const { ref, tip, recent } = source;
  const commit = (await git(["merge-base", "--", tip, head]))?.trim();
  if (commit === undefined || commit === entry || publishedLocally(recent, commit)) {
    return;
  }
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
