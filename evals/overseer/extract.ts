import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { type Launch, escalationSchema } from "../../src/agent/contracts.ts";
import { childReviewContext } from "../../src/agent/overseer-child-evidence.ts";
import { diffSnapshots, type TreeSnapshot } from "../../src/agent/overseer-diff.ts";
import { ReviewWorktrees, skepticEvidence } from "../../src/agent/overseer-worktree.ts";
import { readOwnedWatcher, readWatcherVerdict } from "../../src/agent/overseer-watcher-evidence.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { json, parseCase, specSchema, type Frozen, type Source, type Spec } from "./cases.ts";
import { readJournal, type Cutoff } from "./journal.ts";

type Child = NonNullable<Spec["child"]>;
export interface Extraction {
  readonly journal: string;
  readonly cutoff: Cutoff;
  readonly ownerJournal?: string | undefined;
  readonly ownerCutoff: Cutoff;
  readonly watcherJobs: readonly string[];
  readonly watcherLogs: readonly string[];
  readonly repo?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly focusFrom?: string | undefined;
  readonly escalation?: string | undefined;
}

// Only the assignment and owner identity are used by checkpointGuidance. Keep
// the scratch launch detached from any installed agent or historical run.
export function launchFor(source: Source, child: Child, base: string): Launch {
  return {
    version: 1,
    id: source.sessionId,
    rootId: source.sessionId,
    owner: child.owner ?? "",
    cwd: base,
    agentDir: base,
    sdk: "",
    entry: "",
    sessionFile: "",
    sessionId: source.sessionId,
    prompt: child.taskPrompt,
    context: "fresh",
    provider: "",
    model: "",
    thinking: "off",
    trusted: false,
    createdAt: Date.parse(source.timestamp),
  };
}

function tree(repo: string, commonGitDir: string, id: string | undefined) {
  if (id === undefined || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/u.test(id)) {
    throw new Error("Specify full Git object IDs for --from and --to");
  }
  return {
    topLevel: repo,
    commonGitDir,
    isGit: true,
    tree: id,
    unreadable: false,
  } satisfies TreeSnapshot;
}

async function gitEvidence(
  options: Extraction,
  child: Child,
  source: Source,
  base: string,
): Promise<Child> {
  if (options.repo === undefined) {
    throw new Error("Git evidence requires --repo");
  }
  const repo = path.resolve(options.repo);
  const signal = new AbortController().signal;
  const commonGitDir = execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    {
      cwd: repo,
      encoding: "utf8",
    },
  ).replace(/\r?\n$/u, "");
  const snapshot = tree(repo, commonGitDir, options.to);
  const delta = (from: string | undefined) =>
    diffSnapshots(repo, tree(repo, commonGitDir, from), snapshot, { signal, excerptLimit: 3000 });
  const full = await delta(options.from);
  const focus = options.focusFrom === undefined ? full : await delta(options.focusFrom);
  if (full.unreadable || focus.unreadable) {
    throw new Error("Frozen tree comparison is unreadable");
  }
  // Never snapshot the live checkout. There are no co-resident child runs
  // in the replay workspace; use only this explicitly supplied pair of trees.
  const checkout = await new ReviewWorktrees([], signal).select(base);
  const evidence = await skepticEvidence(
    base,
    launchFor(source, child, base),
    {
      checkout,
      snapshot,
      base: options.from ?? "",
      top: repo,
      full,
      focus,
    },
    signal,
  );
  const supplementalContext = await childReviewContext(
    snapshot,
    { ...evidence, siblingAssignments: child.siblingAssignments ?? evidence.siblingAssignments },
    signal,
  );
  const { focus: specFocus, supplementalContext: _context, ...spec } = child;
  const resolvedFocus = evidence.focus ?? specFocus;
  return {
    ...spec,
    tree: snapshot.tree,
    diff: evidence.diff,
    changedFiles: evidence.changedFiles,
    ...(supplementalContext === undefined ? {} : { supplementalContext }),
    ...(resolvedFocus === undefined ? {} : { focus: resolvedFocus }),
  };
}

function escalationEvidence(child: Child, file: string): Child {
  const pause = json(file);
  assertValid(escalationSchema, pause);
  if (
    pause.diffCommand !== undefined ||
    pause.intendedDiffCommand !== undefined ||
    !pause.diffExcerpt.startsWith("diff --git ")
  ) {
    throw new Error("Escalation is only an excerpt. Supply full tree IDs or a frozen diff.");
  }
  return {
    ...child,
    tree: pause.diffDigest,
    diff: pause.diffExcerpt,
    changedFiles: pause.changedFiles,
  };
}

function watchers(options: Extraction, source: Source) {
  const logs = new Set(options.watcherLogs.map((file) => path.resolve(file)));
  for (const file of options.watcherJobs) {
    if (path.basename(file) !== "job.json") {
      throw new Error("Expected watcher job.json");
    }
    logs.add(path.resolve(path.dirname(file), "output.log"));
  }
  const session = {
    getSessionDir: () => path.dirname(options.journal),
    getSessionFile: () => path.resolve(options.journal),
    getSessionId: () => source.sessionId,
  };
  return [...logs].map((logFile) => watcher(logFile, session, source));
}
function watcher(logFile: string, session: Parameters<typeof readOwnedWatcher>[0], source: Source) {
  const receipt = readOwnedWatcher(session, logFile);
  if (!receipt) {
    throw new Error("Missing session-owned watcher job");
  }
  const { job, createdAt } = receipt;
  const saved = readWatcherVerdict(session, job, logFile);
  if (!saved || saved.writtenAt > Date.parse(source.timestamp)) {
    throw new Error("Watcher verdict missing or written after journal cutoff");
  }
  return {
    id: job.id,
    logFile,
    command: job.command,
    observedAt: saved.writtenAt,
    verdict: saved.text,
    ...(job.cwd === undefined ? {} : { cwd: job.cwd }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

async function childEvidence(spec: Spec, options: Extraction, source: Source, base: string) {
  if (!spec.child) {
    throw new Error("Missing child specification");
  }
  if (options.repo !== undefined || options.from !== undefined || options.to !== undefined) {
    const siblingAssignments =
      spec.child.siblingAssignments ?? spec.extraContext?.siblingAssignments;
    const child =
      siblingAssignments === undefined ? spec.child : { ...spec.child, siblingAssignments };
    return gitEvidence(options, child, source, base);
  }
  return options.escalation === undefined
    ? spec.child
    : escalationEvidence(spec.child, options.escalation);
}

export async function extract(spec: unknown, options: Extraction, base: string): Promise<Frozen> {
  assertValid(specSchema, spec);
  const source = readJournal(options.journal, options.cutoff);
  const common = { ...spec, version: 1, source };
  if (spec.parent) {
    const captured = watchers(options, source);
    const parent = captured.length === 0 ? spec.parent : { ...spec.parent, watchers: captured };
    return parseCase({ ...common, parent });
  }
  const child = await childEvidence(spec, options, source, base);
  const ownerSource =
    options.ownerJournal === undefined
      ? undefined
      : readJournal(options.ownerJournal, options.ownerCutoff);
  return parseCase({ ...common, child, ...(ownerSource === undefined ? {} : { ownerSource }) });
}
