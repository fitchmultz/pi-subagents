import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Flags } from "./cli.ts";
import * as sdk from "@earendil-works/pi-coding-agent";
import { rememberSDK } from "../../src/agent/host.ts";
import { home, json, loadCase, privateDir, save, saveCase } from "./cases.ts";
import { prepare } from "./evidence.ts";
import { extract } from "./extract.ts";
import { readTapes, type Tape } from "./recording.ts";
import { runCase } from "./replay.ts";
import { report, markdown, type Host, type Trial } from "./score.ts";
import { arm, loadCustom, type Arm, type Custom } from "./strategies.ts";

function positive(value: string | undefined) {
  if (value === undefined) {
    return;
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error("Expected a positive integer");
  }
  return n;
}

function cutoff(flags: Flags, source: "" | "owner-") {
  return {
    line: positive(flags[`${source}line`]),
    leaf: flags[`${source}leaf`],
    bytes: positive(flags[`${source}bytes`]),
    sha256: flags[`${source}sha256`],
  };
}

function scratch() {
  const root =
    process.platform === "darwin" && fs.existsSync("/Volumes/Scratch")
      ? "/Volumes/Scratch"
      : os.tmpdir();
  return fs.mkdtempDisposableSync(path.join(root, "overseer-"));
}

async function freeze(flags: Flags, dir: string) {
  if (flags.spec === undefined || flags.journal === undefined) {
    throw new Error("Extraction requires --spec and --journal");
  }
  const destination = privateDir(dir, flags["allow-repo-dir"]);
  const item = await extract(json(flags.spec), {
    journal: flags.journal,
    cutoff: cutoff(flags, ""),
    ownerCutoff: cutoff(flags, "owner-"),
    ownerJournal: flags["owner-journal"],
    watcherJobs: flags["watcher-job"] ?? [],
    watcherLogs: flags["watcher-log"] ?? [],
    repo: flags.repo,
    from: flags.from,
    to: flags.to,
    focusFrom: flags["focus-from"],
    escalation: flags.escalation,
  });
  using tmp = scratch();
  await prepare(item, tmp.path);
  saveCase(destination, item);
  console.log("Frozen one verified case.");
}

function caseFiles(dir: string) {
  if (fs.statSync(dir).isFile()) {
    return [dir];
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(dir, name));
  if (files.length === 0) {
    throw new Error("No frozen cases");
  }
  return files;
}

function casesIn(dir: string) {
  const ids = new Set<string>();
  return caseFiles(dir).map((file) => {
    const item = loadCase(file);
    const id = item.id.toLowerCase();
    if (ids.has(id)) {
      throw new Error("Duplicate case id");
    }
    ids.add(id);
    return item;
  });
}

interface Run {
  registry: sdk.ModelRegistry | undefined;
  custom: Custom | undefined;
  captures: string | undefined;
  repeats: number;
}

interface PreparedCase {
  item: ReturnType<typeof loadCase>;
  arms: Arm[];
  index: number;
  base: string;
  prepared: Awaited<ReturnType<typeof prepare>>;
  recordings: readonly Tape[];
}

async function one(run: Run, plan: PreparedCase) {
  const { item, arms, index, base, prepared, recordings } = plan;
  const result = await runCase(
    { item, base, prepared, registry: run.registry, recordings, custom: run.custom },
    arms,
    index,
    run.repeats,
  );
  if (run.captures !== undefined) {
    save(run.captures, item.id + ".json", JSON.stringify(result.tapes) + "\n");
  }
  return result.trials;
}

function destinations(flags: Flags) {
  const live = flags.live === true;
  if (live && flags.recordings !== undefined) {
    throw new Error("Use either --live or --recordings");
  }
  const id = randomUUID();
  const allow = flags["allow-repo-dir"];
  const out = privateDir(flags.out ?? path.join(home, "reports", id), allow);
  if (["report.json", "summary.md"].some((file) => fs.existsSync(path.join(out, file)))) {
    throw new Error("Reports already exist. Choose a fresh --out directory.");
  }
  const captures = live
    ? privateDir(flags.captures ?? path.join(home, "recordings", id), allow)
    : undefined;
  return { out, live, captures };
}
function planCases(dir: string, flags: Flags, compare: boolean) {
  const defaults = compare ? "baseline,causal-evidence,evidence-rich" : "baseline";
  const names = [...new Set((flags.strategies ?? defaults).split(",").map((name) => name.trim()))];
  const loaded = casesIn(dir).map((item) => ({
    item,
    arms: names.map((name) => arm(name, flags.judge ?? item.judge ?? "auto")),
  }));
  const needsCustom = loaded.some(({ arms }) => arms.some(({ strategy }) => strategy === "custom"));
  if (needsCustom !== (flags.module !== undefined)) {
    throw new Error("Use the custom strategy and --module together");
  }
  return loaded;
}

function recordingsFor(
  flags: Flags,
  loaded: ReturnType<typeof planCases>,
  live: boolean,
  captures: string | undefined,
) {
  for (const { item } of loaded) {
    if (captures !== undefined && fs.existsSync(path.join(captures, item.id + ".json"))) {
      throw new Error("Recording already exists. Choose a fresh --captures directory.");
    }
  }
  if (live) {
    return;
  }
  const directory = flags.recordings ?? path.join(home, "recordings");
  return loaded.map(({ item }) => readTapes(path.join(directory, item.id + ".json")));
}

async function runWorkers(
  prepared: readonly PreparedCase[],
  concurrency: number,
  run: Run,
  perCase: Trial[][],
) {
  let next = 0;
  let failed = false;
  let failure: Error | undefined;
  const worker = async () => {
    while (!failed && next < prepared.length) {
      const index = next++;
      const plan = prepared[index];
      if (plan === undefined) {
        continue;
      }
      try {
        perCase[index] = await one(run, plan);
      } catch (error) {
        failed = true;
        failure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failure !== undefined) {
    throw failure;
  }
}

async function execute(dir: string, flags: Flags, compare: boolean, host: Host) {
  const loaded = planCases(dir, flags, compare);
  const repeats = positive(flags.repeats) ?? 1;
  const concurrency = Math.min(positive(flags.concurrency) ?? 1, loaded.length);
  const custom = flags.module === undefined ? undefined : await loadCustom(flags.module);
  const { out, live, captures } = destinations(flags);
  const recordings = recordingsFor(flags, loaded, live, captures);
  using stack = new DisposableStack();
  const prepared: PreparedCase[] = [];
  for (const [index, plan] of loaded.entries()) {
    const tmp = scratch();
    stack.use(tmp);
    prepared.push({
      ...plan,
      index,
      base: tmp.path,
      prepared: await prepare(plan.item, tmp.path),
      recordings: recordings?.[index] ?? [],
    });
  }
  const runtime = live ? await sdk.ModelRuntime.create() : undefined;
  const perCase: Trial[][] = loaded.map(() => []);
  try {
    const registry = runtime === undefined ? undefined : new sdk.ModelRegistry(runtime);
    await runWorkers(prepared, concurrency, { registry, custom, captures, repeats }, perCase);
  } finally {
    await runtime?.dispose();
  }
  const trials = perCase.flat();
  const result = report(trials, host, live, flags["include-sensitivity"]);
  save(out, "report.json", JSON.stringify(result, null, 2) + "\n");
  save(out, "summary.md", markdown(result));
  console.log(`${trials.length} trials. Reports: ${out}`);
  if (captures !== undefined) {
    console.log("Private recordings:", captures);
  }
}

export async function dispatch(
  command: string,
  flags: Flags,
  fork: { commit: string | null } | undefined,
): Promise<void> {
  rememberSDK(sdk);
  const host: Host = {
    kind: fork ? "fork" : "official",
    version: sdk.VERSION,
    ...(fork && fork.commit !== null ? { commit: fork.commit } : {}),
  };
  const cases = flags.cases ?? path.join(home, "cases");
  if (command === "extract") {
    return freeze(flags, cases);
  }
  if (command === "run" || command === "compare") {
    return execute(cases, flags, command === "compare", host);
  }
  if (command !== "validate") {
    throw new Error("Unknown replay command");
  }
  const items = casesIn(cases);
  for (const item of items) {
    using tmp = scratch();
    await prepare(item, tmp.path);
  }
  console.log(`Validated ${items.length} cases.`);
}
