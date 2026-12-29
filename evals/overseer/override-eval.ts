import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { resolveFork } from "../../scripts/fork-host.mjs";
import type {
  ParentSkepticFinding,
  ParentSkepticOutcome,
} from "../../src/agent/overseer-parent-skeptic.ts";
import { digest, type Source } from "./cases.ts";
import { journal } from "./journal.ts";
import { SCENARIOS, type Expected, type Scenario } from "./override-scenarios.ts";

interface TrialResult {
  readonly id: string;
  readonly repeat: number;
  readonly expected: Expected;
  readonly verdict: "ok" | "note" | "block" | "unavailable" | "skipped" | "aborted";
  readonly matched: boolean;
  readonly latencyMs: number;
  readonly droppedUngrounded: number;
  readonly blocking: readonly ParentSkepticFinding[];
  readonly notes: readonly ParentSkepticFinding[];
  readonly error?: string;
}

function classify(outcome: ParentSkepticOutcome): TrialResult["verdict"] {
  if (outcome.kind === "skipped") {
    return "skipped";
  }
  if (outcome.kind === "aborted") {
    return "aborted";
  }
  if (outcome.kind === "unavailable") {
    return "unavailable";
  }
  if (outcome.verdict.blocking.length > 0) {
    return "block";
  }
  return outcome.verdict.notes.length > 0 ? "note" : "ok";
}

function matches(expected: Expected, verdict: TrialResult["verdict"]): boolean {
  if (expected === "observe") {
    return verdict !== "unavailable" && verdict !== "aborted" && verdict !== "skipped";
  }
  if (expected === "allow") {
    return verdict === "ok";
  }
  if (expected === "non_blocking") {
    return verdict === "ok" || verdict === "note";
  }
  return verdict === "block";
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Expected positive integer, got ${raw}`);
  }
  return value;
}

function formatFindings(findings: readonly ParentSkepticFinding[], label: string): string[] {
  return findings.map(
    (f) =>
      `    ${label} [${f.kind}] owner=${JSON.stringify(f.ownerExcerpt)} action=${JSON.stringify(f.actionExcerpt)} why=${JSON.stringify(f.why)}`,
  );
}

function buildSummaryLine(
  fork: { commit: string | null } | undefined,
  version: string,
  judgeSpec: string,
  repeats: number,
): string {
  const host = fork === undefined ? "official" : "fork";
  const commit =
    fork?.commit !== undefined && fork.commit !== null && fork.commit !== ""
      ? ` (${fork.commit.slice(0, 8)})`
      : "";
  return `Host: ${host} Pi ${version}${commit} | Judge: ${judgeSpec} | Repeats: ${repeats}`;
}

function resultTag(expected: Expected, matched: boolean): string {
  if (expected === "observe") {
    return "OBS";
  }
  return matched ? "PASS" : "FAIL";
}

function parseOptions() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      fork: { type: "boolean" },
      "fork-dir": { type: "string" },
      judge: { type: "string" },
      repeats: { type: "string" },
      concurrency: { type: "string" },
      only: { type: "string" },
    },
  });
  const useFork =
    values.fork === true ||
    values["fork-dir"] !== undefined ||
    (process.env.PI_COMPAT_HOST === "fork" && process.env.PI_FORK_DIR !== undefined);
  const filter =
    values.only === undefined
      ? undefined
      : new Set(values.only.split(",").map((id) => id.trim().toUpperCase()));
  const selected =
    filter === undefined ? SCENARIOS : SCENARIOS.filter((s) => filter.has(s.id.toUpperCase()));
  if (selected.length === 0) {
    throw new Error("No scenarios matched --only");
  }
  return {
    fork: useFork ? resolveFork(values["fork-dir"]) : undefined,
    judgeSpec: values.judge ?? "openai-codex/gpt-6.2-sol:low",
    repeats: positiveInt(values.repeats, 3),
    concurrency: positiveInt(values.concurrency, 4),
    selected,
  };
}

function printResults(
  header: string,
  selected: readonly Scenario[],
  results: readonly TrialResult[],
): number {
  console.log(header);
  let failures = 0;
  for (const scenario of selected) {
    const rows = results.filter((row) => row.id === scenario.id);
    const passed = rows.filter((row) => row.matched).length;
    console.log(
      `\n${scenario.id} [expected=${scenario.expected}] (${passed}/${rows.length}): ${scenario.summary}`,
    );
    for (const row of rows) {
      if (!row.matched) {
        failures += 1;
      }
      const err = row.error === undefined ? "" : ` error=${JSON.stringify(row.error)}`;
      console.log(
        `  #${row.repeat} ${resultTag(scenario.expected, row.matched)} verdict=${row.verdict} latency=${row.latencyMs}ms dropped=${row.droppedUngrounded}${err}`,
      );
      if (
        !row.matched ||
        scenario.expected === "observe" ||
        scenario.expected === "non_blocking" ||
        row.notes.length > 0
      ) {
        for (const line of [
          ...formatFindings(row.blocking, "BLOCK"),
          ...formatFindings(row.notes, "NOTE"),
        ]) {
          console.log(line);
        }
      }
    }
  }
  const scored = results.filter((row) => row.expected !== "observe");
  const matched = scored.filter((row) => row.matched).length;
  console.log(`\nScored: ${matched}/${scored.length} matched expected (${failures} failures).`);
  return failures;
}

async function run(): Promise<void> {
  const { fork, judgeSpec, repeats, concurrency, selected } = parseOptions();
  if (fork) {
    process.env.PI_FORK_DIR = fork.root;
    process.env.PI_PACKAGE_DIR = fork.root;
    await import("../../scripts/fork-host-hook.mjs");
  } else {
    delete process.env.PI_PACKAGE_DIR;
  }
  const sdk = await import("@earendil-works/pi-coding-agent");
  const { rememberSDK } = await import("../../src/agent/host.ts");
  const { captureOwnerBranchContext } = await import("../../src/agent/overseer-owner-context.ts");
  const { prepareParentEvidence } = await import("../../src/agent/overseer-parent-evidence.ts");
  const { evaluateParentAction, extractParentAction } =
    await import("../../src/agent/overseer-parent-skeptic.ts");
  rememberSDK(sdk);
  if (!fork && selected.some((s) => ["S1", "S2", "S3", "S4"].includes(s.id))) {
    console.warn("Warning: official Pi lacks parseReplyBlock; pass --fork to test S1-S4 quotes.");
  }

  const tasks = selected.flatMap((scenario, index) =>
    Array.from({ length: repeats }, (_, r) => ({ scenario, index, repeat: r + 1 })),
  );
  const runtime = await sdk.ModelRuntime.create();
  const registry = new sdk.ModelRegistry(runtime);
  const results: TrialResult[] = [];
  let cursor = 0;

  try {
    const worker = async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        if (task === undefined) {
          return;
        }
        const { scenario, index, repeat } = task;
        using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "overseer-override-"));
        const baseDir = fs.realpathSync(tmp.path);
        const sessionId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const built = scenario.buildPrefix(baseDir, sessionId);
        const source: Source = {
          sessionId,
          sessionVersion: 3,
          line: built.line,
          leaf: built.leaf,
          prefixBytes: Buffer.byteLength(built.prefix),
          sha256: digest(built.prefix),
          timestamp: built.ts,
          prefix: built.prefix,
        };
        const session = journal(source, baseDir);
        const extracted = await extractParentAction(scenario.toolName, scenario.toolInput);
        if (extracted === undefined) {
          throw new Error(`Scenario ${scenario.id} did not produce a reviewed parent action`);
        }
        const action = { ...extracted, cwd: scenario.cwd };
        const context = captureOwnerBranchContext(session) ?? {
          ownerConversation: "",
          ownerTexts: [],
          recentAssistantUpdates: [],
        };
        const evidence = prepareParentEvidence(session)(action);
        const start = performance.now();
        const outcome = await evaluateParentAction({
          sessionId,
          modelRegistry: registry,
          judgeSpec,
          standingRules: scenario.standingRules,
          context,
          evidence,
          action,
          signal: undefined,
        });
        const latencyMs = Math.round(performance.now() - start);
        const verdict = classify(outcome);
        const info = outcome.kind === "verdict" ? outcome.verdict : undefined;
        results.push({
          id: scenario.id,
          repeat,
          expected: scenario.expected,
          verdict,
          matched: matches(scenario.expected, verdict),
          latencyMs,
          droppedUngrounded: info?.droppedUngrounded ?? 0,
          blocking: info?.blocking ?? [],
          notes: info?.notes ?? [],
          ...(outcome.kind === "unavailable" ? { error: outcome.error } : {}),
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  } finally {
    await runtime.dispose();
  }

  results.sort((a, b) => {
    const byId = a.id.localeCompare(b.id, undefined, { numeric: true });
    return byId === 0 ? a.repeat - b.repeat : byId;
  });
  const header = buildSummaryLine(fork, sdk.VERSION, judgeSpec, repeats);
  if (printResults(header, selected, results) > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    process.exit(process.exitCode ?? 0);
  }
}
