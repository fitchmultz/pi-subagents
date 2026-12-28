import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WordPart } from "sh-syntax";
import { unwrapCommandTokens } from "./overseer-bash-wrappers.ts";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
  judgeCheckpointsSchema,
  judgeUnavailableSchema,
  type Escalation,
  type JudgeCheckpoint,
  type JudgeCheckpoints,
  type JudgeUnavailable,
  type SkepticFinding,
  type ToolErrorTurn,
} from "./contracts.ts";
import { read, runDirectory, write } from "./storage.ts";

export const TREE_DIFF = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

export const diffContext = (lineCount: number): string => (lineCount <= 500 ? "-U8" : "-U3");

export const literalPaths = (paths: readonly string[] = []): string[] =>
  paths.map((file) => `:(top,literal)${file}`);

export function treeDiffCommand(
  from: string,
  to: string,
  lineCount: number,
  paths?: readonly string[],
): string {
  const command = `git ${TREE_DIFF.join(" ")} ${diffContext(lineCount)} ${from} ${to}`;
  if (paths === undefined) {
    return command;
  }
  const specs = literalPaths(paths).map((spec) => `'${spec.replaceAll("'", "'\\''")}'`);
  return `${command} -- ${specs.join(" ")}`;
}

// With -z each raw header and each path is its own field. A rename changes
// both paths, whereas a copy leaves its source untouched.
function rawDiffFiles(raw: string): string[] {
  const fields = raw.split("\0");
  const files: string[] = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    const status = fields[i]?.split(" ").at(-1);
    if (status?.startsWith("R") === true) {
      files.push(fields[i + 1] ?? "");
      i++;
    } else if (status?.startsWith("C") === true) {
      i++;
    }
    files.push(fields[i + 1] ?? "");
  }
  return files;
}

// Git C-quotes paths with control characters, quotes or backslashes even with
// core.quotePath=false. Legacy patches may also encode UTF-8 as octal bytes.
function patchPath(header: string): string {
  const raw = header.replace(/\t?\r?$/u, "");
  if (!raw.startsWith('"')) {
    return raw;
  }
  const escapes: Record<string, string> = {
    a: "\u0007",
    b: "\b",
    t: "\t",
    n: "\n",
    v: "\v",
    f: "\f",
    r: "\r",
  };
  return raw.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./gu, (escape) => {
    if (escape.length === 2) {
      const char = escape.slice(1);
      return escapes[char] ?? char;
    }
    return Buffer.from(
      escape
        .slice(1)
        .split("\\")
        .map((octal) => Number.parseInt(octal, 8)),
    ).toString();
  });
}

const diffLines = (count: string | undefined): number =>
  count === undefined || count === "-" ? 0 : Number(count);

const STAT_ONLY =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb?|poetry\.lock|uv\.lock)$|\.(?:stl|obj|ply|glb|gltf|min\.js|min\.css|map)$/u;

// A literal pathspec also matches descendants when a file became a directory.
function changedDirectories(names: readonly string[]): Set<string> {
  const directories = new Set<string>();
  for (const file of names) {
    let dir = path.posix.dirname(file);
    while (dir !== "." && !directories.has(dir)) {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  return directories;
}

export function patchMetadata(
  stat: string,
  rawDiff: string,
): {
  names: string[];
  digest: string;
  lineCount: number;
  exclusions: string[];
  summary: string;
} {
  const names = rawDiffFiles(rawDiff);
  // Full object IDs and modes distinguish equal-sized edits without reading patches.
  const digest = createHash("sha256").update(rawDiff).digest("hex");
  let lineCount = 0;
  const exclusions = [];
  const rows = [];
  let directories;
  for (const row of stat.split("\n")) {
    const [added, removed, raw = ""] = row.split("\t");
    lineCount += diffLines(added) + diffLines(removed);
    const file = patchPath(raw);
    // Rename notation is not a path. Never infer an exclusion from a destination suffix.
    if (STAT_ONLY.test(file) && !file.includes(" => ")) {
      directories ??= changedDirectories(names);
      if (directories.has(file)) {
        continue;
      }
      exclusions.push(`:(exclude,literal)${file}`);
      rows.push(
        `${raw} ${added === "-" ? "binary" : `+${diffLines(added)}/-${diffLines(removed)}`}`,
      );
    }
  }
  const summary =
    rows.length === 0
      ? ""
      : `## Summarized generated/asset files (stat only)\n${rows.join("\n")}\n\n`;
  return { names, digest, lineCount, exclusions, summary };
}

function patchSection(part: string) {
  const hunk = part.indexOf("\n@@ ");
  if (hunk === -1) {
    return;
  }
  const header = part.slice(0, hunk);
  const paths = /\n--- ([^\n]+)\n\+\+\+ ([^\n]+)$/u.exec(header);
  if (paths?.[1] === undefined || paths[2] === undefined) {
    return;
  }
  const target = patchPath(paths[2]);
  const deleted = target === "/dev/null";
  const file = (deleted ? patchPath(paths[1]) : target).slice(2);
  return { file, deleted, hunks: part.slice(hunk), header };
}

export function diffByFile(
  diff: string,
  options?: { readonly skipDeleted?: boolean },
): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  for (const part of diff.split(/^diff --git /gmu)) {
    const section = patchSection(part);
    if (section && !(options?.skipDeleted === true && section.deleted)) {
      const hunks = sections.get(section.file) ?? [];
      hunks.push(section.hunks);
      sections.set(section.file, hunks);
    }
  }
  return sections;
}

export function hunkDigest(diff: string, file: string): string | undefined {
  for (const part of diff.split(/^diff --git /gmu)) {
    const section = patchSection(part);
    if (section?.file === file) {
      // Git's blob pair stays stable when unrelated churn changes -U8 to -U3.
      const blobs = /^index ([\da-f]+\.\.[\da-f]+)/mu.exec(section.header)?.[1];
      return blobs ?? createHash("sha256").update(section.hunks).digest("hex");
    }
  }
  return undefined;
}

function omission(file: string, hunks: string): string {
  let added = 0;
  let removed = 0;
  for (const marker of hunks.matchAll(/\n([+-])/gu)) {
    if (marker[1] === "+") {
      added++;
    } else {
      removed++;
    }
  }
  return `[Omitted ${added + removed} lines in ${file} due to context limit — inspect file directly] +${added}/-${removed}\n`;
}

const patchParts = (diff: string) => diff.split(/^(?=diff --git )/gmu);

/** Incremental patches compare against the last checkpoint, so even a revert may appear only here. */
export function distinctFocus(diff: string, focus: string | undefined): string | undefined {
  if (focus === undefined || focus === "" || diff === focus) {
    return undefined;
  }
  const full = new Set(patchParts(diff));
  const unique = patchParts(focus).filter((part) => !full.has(part));
  return unique.length === 0 ? undefined : unique.join("");
}

function omissions(parts: string[]) {
  return parts.flatMap((part, index) => {
    const section = patchSection(part);
    if (!section || !part.startsWith("diff --git ") || !/\n[+-][^\n]*\S/u.test(section.hunks)) {
      return [];
    }
    return [{ ...section, parts, index, length: part.length }];
  });
}

function focusOnlyParts(full: string[], diff: string, focus: string | undefined) {
  const incremental = distinctFocus(diff, focus);
  // Under pressure, keep the intended patch over a second view of the same file.
  const files = new Set(omissions(full).map((candidate) => candidate.file));
  const extra = patchParts(incremental ?? "").filter((part) => {
    const section = patchSection(part);
    return section === undefined || !files.has(section.file);
  });
  return { incremental, extra };
}

function hasDroppableFocus(diff: string, full: string[], extra: string[]): boolean {
  return diff.length > 0 && (omissions(full).length > 0 || omissions(extra).length === 0);
}

export function canDropFocus(diff: string, focus: string | undefined): boolean {
  const full = patchParts(diff);
  const { extra } = focusOnlyParts(full, diff, focus);
  return hasDroppableFocus(diff, full, extra);
}

/** Keep file patches indivisible. Spend the budget on source before pure deletions. */
export function compactDiff(
  diff: string,
  focus: string | undefined,
  budget: number,
): { diff: string; focus: string | undefined } | undefined {
  if (budget <= 0) {
    return;
  }
  const full = patchParts(diff);
  const { incremental, extra } = focusOnlyParts(full, diff, focus);
  if (diff.length + (incremental?.length ?? 0) <= budget) {
    return { diff, focus: incremental };
  }
  const focusOnly = extra.join("");
  const droppableFocus = hasDroppableFocus(diff, full, extra);
  const total = diff.length + focusOnly.length;
  if (total <= budget) {
    return { diff, focus: focusOnly === "" ? undefined : focusOnly };
  }
  const omitToFit = (
    fullParts: readonly string[],
    extraParts: readonly string[],
    limit: number,
    omitFull: boolean,
  ): { diff: string; focus: string | undefined } | undefined => {
    const compactedFull = [...fullParts];
    const compactedExtra = [...extraParts];
    const fullCandidates = omissions(compactedFull);
    const extraCandidates = omissions(compactedExtra);
    let retained = fullCandidates.length + extraCandidates.length;
    const candidates = omitFull ? [...fullCandidates, ...extraCandidates] : extraCandidates;
    candidates.sort((a, b) =>
      a.deleted === b.deleted ? b.length - a.length : Number(b.deleted) - Number(a.deleted),
    );
    const banner = "## Context limit — summarized files: ";
    const omitted = new Set<string>();
    let separator = "";
    let size = compactedFull.join("").length + compactedExtra.join("").length + banner.length + 1;
    for (const { parts, index, length, file, hunks } of candidates) {
      const note = omission(file, hunks);
      const label = omitted.has(file) ? "" : separator + file;
      const saved = length - note.length - label.length;
      if (saved <= 0) {
        continue;
      }
      omitted.add(file);
      separator = ", ";
      retained--;
      parts[index] = note;
      size -= saved;
      if (size <= limit && retained > 0) {
        const compactedFocus = compactedExtra.join("");
        return {
          diff: `${banner}${[...omitted].join(", ")}\n${compactedFull.join("")}`,
          focus: compactedFocus === "" ? undefined : compactedFocus,
        };
      }
    }
    return undefined;
  };
  if (diff.length > 0 && diff.length <= budget) {
    return (
      omitToFit(full, extra, budget, false) ??
      (droppableFocus ? { diff, focus: undefined } : undefined)
    );
  }
  const compacted = omitToFit(full, extra, budget, true);
  if (compacted !== undefined || focusOnly === "" || !droppableFocus) {
    return compacted;
  }
  return omitToFit(full, [], budget, true);
}

function literalPart(part: WordPart): string {
  if (part.type === "Lit" || part.type === "SglQuoted") {
    return part.value;
  }
  return part.type === "DblQuoted" ? part.parts.map(literalPart).join("") : "\0";
}

export async function localCiSuite(command: string): Promise<string | undefined> {
  const { parse, walk } = await import("sh-syntax");
  const ast = await parse(command).catch(() => undefined);
  if (ast === undefined) {
    return undefined;
  }
  const calls: string[][] = [];
  walk(ast, (node) => {
    if (node.type === "CallExpr") {
      calls.push(node.args.map((word) => word.parts.map(literalPart).join("")));
    }
    return node.type !== "FuncDecl";
  });
  for (const call of calls) {
    const [exe, first, second] = await unwrapCommandTokens(call, 0, async (raw) =>
      raw.trim().split(/\s+/u),
    );
    const cmd = path.posix.basename(exe ?? "");
    if (first === "ci" && ["pnpm", "yarn", "make"].includes(cmd)) {
      return `${cmd} ci`;
    }
    if (first === "run" && second === "ci" && ["npm", "pnpm", "yarn"].includes(cmd)) {
      return `${cmd} run ci`;
    }
  }
  return undefined;
}

const CONSECUTIVE_ERROR_TURN_LIMIT = 3;

interface ErrorTurn {
  readonly evidence: ToolErrorTurn;
  /** Only compared in memory. Never copied into evidence. */
  readonly failedCalls: readonly ToolCall[];
}

export function turnToolCalls(event: TurnEndEvent): ReadonlyMap<string, ToolCall> {
  const calls = new Map<string, ToolCall>();
  if (event.message.role === "assistant") {
    for (const item of event.message.content) {
      if (item.type === "toolCall" && item.argumentsError === undefined) {
        calls.set(item.id, item);
      }
    }
  }
  return calls;
}

function errorTurn(event: TurnEndEvent, earlier: readonly ErrorTurn[]): ErrorTurn {
  const calls = turnToolCalls(event);
  const failedCalls: ToolCall[] = [];
  const earlierCalls = earlier.flatMap((turn) => turn.failedCalls);
  const tools = event.toolResults.map(({ toolName, toolCallId, isError }) => {
    const result = { toolName, toolCallId, isError };
    const call = isError ? calls.get(toolCallId) : undefined;
    if (call?.name !== toolName) {
      return result;
    }
    failedCalls.push(call);
    const match = earlierCalls.find(
      (prior) =>
        prior.name === call.name &&
        prior.namespace === call.namespace &&
        isDeepStrictEqual(prior.arguments, call.arguments),
    );
    return match === undefined ? result : { ...result, repeatedFrom: match.id };
  });
  return { evidence: { messageEntryId: event.messageEntryId, tools }, failedCalls };
}

export class ToolErrorWindow {
  private readonly turns: ErrorTurn[] = [];

  clear(): void {
    this.turns.length = 0;
  }

  record(event: TurnEndEvent): ToolErrorTurn[] | undefined {
    if (!event.toolResults.some((result) => result.isError)) {
      this.clear();
      return undefined;
    }
    this.turns.push(errorTurn(event, this.turns));
    if (this.turns.length >= CONSECUTIVE_ERROR_TURN_LIMIT) {
      return this.turns.map((turn) => turn.evidence);
    }
    return undefined;
  }
}

export { checkpointKindLabel } from "./run-state.ts";

export function formatFindingsLines(findings: readonly SkepticFinding[]): string[] {
  return findings.map(
    (finding) => `  - [${finding.kind}] ${finding.file}: "${finding.excerpt}" — ${finding.why}`,
  );
}

export function checkpointEvidenceLines(escalation: Escalation): string[] {
  const lines: string[] = [];
  if (escalation.intendedDiffCommand !== undefined) {
    lines.push(`Full intended change for these findings: ${escalation.intendedDiffCommand}`);
  }
  lines.push(`Reason: ${escalation.summary}`);
  if (escalation.findings !== undefined && escalation.findings.length > 0) {
    lines.push("Grounded findings:");
    lines.push(...formatFindingsLines(escalation.findings));
  }
  if (escalation.toolErrorTurns !== undefined) {
    lines.push("Tool outcomes reported by Pi (turn entry and call IDs):");
    for (const { messageEntryId, tools } of escalation.toolErrorTurns) {
      const outcomes = tools.map(({ toolName, toolCallId, isError, repeatedFrom }) => {
        const repeat =
          repeatedFrom === undefined ? "" : ` (same tool and arguments as ${repeatedFrom})`;
        return `${toolName} (${toolCallId}): ${isError ? "failed" : "succeeded"}${repeat}`;
      });
      lines.push(`  Turn ${messageEntryId}: ${outcomes.join("; ")}`);
    }
  }
  return lines;
}

const singleLine = (text: string): string => text.replaceAll(/\s+/gu, " ").trim();

const formatFailedCandidates = (failed: JudgeCheckpoint["failed"]): string =>
  failed === undefined || failed.length === 0
    ? ""
    : `failed: ${failed.map((f) => `${f.model}: ${singleLine(f.reason)}`).join("; ")}`;

function formatCheckpointEntry(entry: JudgeCheckpoint): string {
  const failed = formatFailedCandidates(entry.failed);
  if (entry.outcome === "unavailable") {
    const detail = [entry.error === undefined ? "" : singleLine(entry.error), failed]
      .filter(Boolean)
      .join("; ");
    return detail === "" ? "unavailable" : `unavailable (${detail})`;
  }
  const counts = [
    entry.blockingCount > 0 ? `${entry.blockingCount} blocking` : "",
    entry.noteCount > 0 ? `${entry.noteCount} note` : "",
    entry.droppedUngrounded > 0 ? `${entry.droppedUngrounded} ungrounded dropped` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const meta = [counts, failed].filter(Boolean).join("; ");
  return meta === ""
    ? `${entry.outcome} via ${entry.model}`
    : `${entry.outcome} via ${entry.model} (${meta})`;
}

const judgeUnavailableFile = (base: string, runId: string): string =>
  path.join(runDirectory(base, runId), "judge-unavailable.json");
const judgeCheckpointsFile = (base: string, runId: string): string =>
  path.join(runDirectory(base, runId), "judge-checkpoints.json");

export const judgeUnavailable = (base: string, runId: string): JudgeUnavailable | undefined =>
  read(judgeUnavailableFile(base, runId), judgeUnavailableSchema);

export function recordJudgeUnavailable(base: string, runId: string, summary: string): void {
  write(judgeUnavailableFile(base, runId), { at: Date.now(), summary });
}

export function clearJudgeUnavailable(base: string, runId: string): void {
  fs.rmSync(judgeUnavailableFile(base, runId), { force: true });
}

export function readJudgeCheckpoints(base: string, runId: string): JudgeCheckpoint[] {
  return read(judgeCheckpointsFile(base, runId), judgeCheckpointsSchema)?.checkpoints ?? [];
}

const MAX_PERSISTED_JUDGE_CHECKPOINTS = 200;

export function recordJudgeCheckpoint(
  base: string,
  runId: string,
  checkpoint: JudgeCheckpoint,
): JudgeCheckpoint {
  const next: JudgeCheckpoints = {
    version: 1,
    checkpoints: [...readJudgeCheckpoints(base, runId), checkpoint].slice(
      -MAX_PERSISTED_JUDGE_CHECKPOINTS,
    ),
  };
  write(judgeCheckpointsFile(base, runId), next);
  return checkpoint;
}

export function inspectJudgeCheckpoints(
  base: string,
  runId: string,
  formatTime: (at: number) => string,
): { readonly checkpoints?: JudgeCheckpoint[]; readonly lines: string[] } {
  const all = readJudgeCheckpoints(base, runId);
  if (all.length === 0) {
    return { lines: [] };
  }
  const checkpoints = all.slice(-20);
  const label =
    all.length > checkpoints.length
      ? `latest ${checkpoints.length} of ${all.length}`
      : String(checkpoints.length);
  return {
    checkpoints,
    lines: [
      `Overseer reviews (${label}):`,
      ...checkpoints.map((entry) => `  ${formatTime(entry.at)}: ${formatCheckpointEntry(entry)}`),
    ],
  };
}
