import { isAttachment } from "../pi-intercom/types.ts";

export const RECENT_UPDATES_MAX_ITEMS = 12;
export const RECENT_UPDATES_MAX_CHARS = 12_000;
export const MIN_RECENT_UPDATE_BUDGET_CHARS = 64;
const MIN_VERIFICATION_CHARS = 8_000;
const MIN_POLICY_CHARS = 512;
const MIN_ACTION_CHARS = 1_024;
export const MAX_ACTION_CHARS = 16_000;

const ROW_CHARS = Math.floor(RECENT_UPDATES_MAX_CHARS / RECENT_UPDATES_MAX_ITEMS);

export const PARENT_EVIDENCE_BUDGET = {
  recordsPerKind: RECENT_UPDATES_MAX_ITEMS,
  resultChars: ROW_CHARS,
  // Leave most of the row for the result, and up to two rows' worth for peer context.
  targetChars: Math.floor(ROW_CHARS / 2),
  peerChars: ROW_CHARS * 2,
  runChars: ROW_CHARS * 2,
  siblingChars: ROW_CHARS * 2,
} as const;

export interface ParentAction {
  readonly kind: "delegate" | "continue" | "intercom" | "bash";
  readonly label: string;
  readonly text: string;
  readonly cwd?: string | undefined;
  readonly siblings?: readonly string[];
}

export function readActionString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

const ACTION_META_KEYS = [
  "id",
  "to",
  "name",
  "cwd",
  "readOnly",
  "context",
  "forkEntryId",
  "model",
  "thinking",
  "persistent",
] as const;

function formatActionInput(input: Record<string, unknown>, prompt: string): string {
  const meta: Record<string, unknown> = {};
  for (const key of ACTION_META_KEYS) {
    if (input[key] !== undefined) {
      meta[key] = input[key];
    }
  }
  return Object.keys(meta).length === 0
    ? prompt
    : `Arguments: ${JSON.stringify(meta)}\nPrompt:\n${prompt}`;
}

function attachmentText(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .filter(isAttachment)
    .map(
      ({ type, name, content }) =>
        `\n\nAttachment (${type}): ${name}\n${evidenceExcerpt(content, 4_000)}`,
    )
    .join("");
}

function promptAction(
  kind: "delegate" | "continue" | "intercom",
  baseLabel: string,
  suffix: string | undefined,
  input: Record<string, unknown>,
): ParentAction | undefined {
  const prompt = readActionString(input, kind === "intercom" ? "message" : "prompt");
  if (prompt === undefined) {
    return undefined;
  }
  const label = suffix === undefined ? baseLabel : `${baseLabel} (${evidenceExcerpt(suffix, 256)})`;
  const attachments = kind === "intercom" ? attachmentText(input.attachments) : "";
  return { kind, label, text: formatActionInput(input, prompt) + attachments };
}

export function coordinationAction(
  toolName: string,
  input: Record<string, unknown>,
): ParentAction | undefined {
  if (toolName === "delegate") {
    return promptAction("delegate", "delegate", readActionString(input, "name"), input);
  }
  if (toolName === "agent_runs" && input.action === "continue") {
    return promptAction("continue", "agent_runs continue", readActionString(input, "id"), input);
  }
  if (toolName === "intercom" && input.action === "send") {
    return promptAction("intercom", "intercom send", readActionString(input, "to"), input);
  }
  return undefined;
}

const TRUNCATED_PREFIX = "...[truncated]\n";

export function formatRecentAssistantUpdates(
  updates: readonly string[],
  budget: number,
): string | undefined {
  if (updates.length === 0) {
    return undefined;
  }
  if (budget < MIN_RECENT_UPDATE_BUDGET_CHARS) {
    return undefined;
  }
  const kept: string[] = [];
  let usedChars = 0;
  for (const entry of updates.slice(-RECENT_UPDATES_MAX_ITEMS).reverse()) {
    const separator = kept.length > 0 ? 2 : 0;
    if (usedChars + separator + entry.length <= budget) {
      kept.push(entry);
      usedChars += separator + entry.length;
      continue;
    }
    if (kept.length === 0) {
      const keepChars = Math.max(1, budget - TRUNCATED_PREFIX.length);
      return `${TRUNCATED_PREFIX}${entry.slice(-keepChars)}`;
    }
    break;
  }
  kept.reverse();
  const omitted = updates.length - kept.length;
  const notice = `[${omitted} earlier parent update(s) omitted; showing the most recent since the last owner turn or rollover.]`;
  if (usedChars + notice.length + 2 <= budget && omitted > 0) {
    kept.unshift(notice);
  }
  return kept.join("\n\n");
}

export function standingRuleSections(
  rules: string | readonly string[] | undefined,
): readonly string[] {
  if (typeof rules === "string") {
    return rules.length > 0 ? [rules] : [];
  }
  return rules ?? [];
}

export function actionInBatch(
  proposed: ParentAction,
  toolCallId: string,
  batch: ReadonlyMap<string, string>,
): ParentAction {
  const siblings = batch
    .entries()
    .filter(([id]) => id !== toolCallId)
    .take(RECENT_UPDATES_MAX_ITEMS)
    .map(([, row]) => row)
    .toArray();
  return siblings.length === 0 ? proposed : { ...proposed, siblings };
}

export function formatBatchContext(
  action: ParentAction,
  runs: readonly string[] | undefined,
  budget: number,
): string {
  // Keep at least half the verification allocation for checks on small reviewers.
  const available = Math.floor(budget / 2);
  const runSection = formatEvidenceSection(
    "## Active and recent child runs (harness-verified)",
    runs ?? [],
    Math.min(PARENT_EVIDENCE_BUDGET.runChars, available),
  );
  const heading = "## Sibling actions in this batch (context only)";
  const siblings = action.siblings ?? [];
  const siblingBudget = Math.min(
    PARENT_EVIDENCE_BUDGET.siblingChars,
    available - runSection.length,
  );
  const share = Math.floor((siblingBudget - heading.length) / Math.max(1, siblings.length)) - 2;
  const siblingSection = formatEvidenceSection(
    heading,
    siblings.map((row) => evidenceExcerpt(row, Math.max(MIN_RECENT_UPDATE_BUDGET_CHARS, share))),
    siblingBudget,
  );
  return [runSection, siblingSection].filter((text) => text !== "").join("\n\n");
}

export interface VerificationCheck {
  readonly text: string;
  readonly expand?: ((budget: number) => string) | undefined;
  readonly terminalWatcher: boolean;
}

/** Reserve a useful excerpt from each required section before fitting verification evidence. */
export function parentPromptBudget(
  available: number,
  ownerChars: number,
  rulesChars: number,
  actionChars: number,
):
  | { readonly verification: number; readonly ownerMinimum: number; readonly actionMinimum: number }
  | undefined {
  const ownerMinimum = Math.min(ownerChars, MIN_POLICY_CHARS);
  const actionMinimum = Math.min(actionChars, MIN_ACTION_CHARS);
  const policyMinimum = ownerMinimum + Math.min(rulesChars, MIN_POLICY_CHARS);
  if (available < policyMinimum + actionMinimum) {
    return undefined;
  }
  const reserve = Math.min(MIN_VERIFICATION_CHARS, available - policyMinimum - actionMinimum);
  const spare = Math.max(
    0,
    available - ownerChars - rulesChars - Math.min(actionChars, MAX_ACTION_CHARS),
  );
  return {
    verification: Math.min(RECENT_UPDATES_MAX_CHARS, Math.max(reserve, spare)),
    ownerMinimum,
    actionMinimum,
  };
}

export function evidenceExcerpt(text: string, budget = PARENT_EVIDENCE_BUDGET.resultChars): string {
  const trimmed = text.trim();
  if (trimmed.length <= budget) {
    return trimmed;
  }
  const gap = "\n[…]\n";
  const available = budget - gap.length;
  if (available < 4) {
    return trimmed.slice(0, Math.max(0, budget));
  }
  // Keep the target and provenance at the start, and final conclusions at the end.
  const tail = Math.floor(available / 4);
  return `${trimmed.slice(0, available - tail)}${gap}${trimmed.slice(-tail)}`;
}

const RULE_SEPARATOR = "\n\n";

export function standingRuleChars(sections: readonly string[]): number {
  return sections.reduce(
    (total, section, index) => total + section.length + (index === 0 ? 0 : RULE_SEPARATOR.length),
    0,
  );
}

export function fitStandingRuleSections(sections: readonly string[], budget: number): string {
  if (standingRuleChars(sections) <= budget) {
    return sections.join(RULE_SEPARATOR);
  }
  // Pi loads global instructions first. Never excerpt them to make room for local rules.
  const indexed = sections.map((text, index) => ({ text, index }));
  return fitPriorityExcerpts(indexed, budget, RULE_SEPARATOR.length)
    .map(({ text }) => text)
    .join(RULE_SEPARATOR);
}

interface IndexedExcerpt {
  readonly index: number;
  readonly text: string;
}

/** Prioritize the first viable section, fit shorter ones next, and return them in source order. */
export function fitPriorityExcerpts(
  sections: readonly IndexedExcerpt[],
  budget: number,
  separator: number,
  minimum = 1,
): readonly IndexedExcerpt[] {
  const first = sections.find(({ text }) => Math.min(text.length, minimum) <= budget);
  if (first === undefined || budget <= 0) {
    return [];
  }
  if (first.text.length > budget) {
    return [{ index: first.index, text: evidenceExcerpt(first.text, budget) }];
  }
  const remaining = budget - first.text.length;
  // Reserve a whole short section or a useful excerpt before paying for another label.
  const candidates = sections
    .filter((section) => section !== first)
    .sort((a, b) => a.text.length - b.text.length);
  const later = [];
  let spare = remaining;
  for (const section of candidates) {
    spare -= separator + Math.min(section.text.length, minimum);
    if (spare < 0) {
      break;
    }
    later.push(section);
  }
  let available = remaining - later.length * separator;
  const fitted = later.map(({ index, text }, position) => {
    const share = Math.floor(available / (later.length - position));
    const excerpt = text.length > share ? evidenceExcerpt(text, share) : text;
    available -= excerpt.length;
    return { index, text: excerpt };
  });
  return [first, ...fitted].sort((a, b) => a.index - b.index);
}

function fitVerificationChecks(
  checks: readonly VerificationCheck[],
  other: readonly string[],
  budget: number,
): string[] {
  const full = checks.map(({ text }) => text);
  const used = checks.reduce((total, { text }) => total + text.length + 2, 0);
  const watcher = checks.find(({ terminalWatcher }) => terminalWatcher);
  const priority = watcher ?? checks[0];
  if (priority === undefined) {
    return full;
  }
  // Reserve the latest terminal receipt, or the newest direct result when
  // there's no watcher. Pool half of oversized rows' shares for fresh results.
  // When direct checks fit, expand only into space left after child reports and tool results.
  // If the checks alone overflow, those rows were already beyond the newest-first cutoff.
  const checksFit = used <= budget;
  const reserved = checksFit ? other.reduce((total, row) => total + row.length + 2, 0) : 0;
  const available = budget - checks.length * 2 - reserved;
  const share =
    checks.length === 1
      ? available
      : Math.floor((available - priority.text.length) / (checks.length - 1));
  if (share < MIN_RECENT_UPDATE_BUDGET_CHARS) {
    return full;
  }
  const floor = Math.max(MIN_RECENT_UPDATE_BUDGET_CHARS, Math.floor(share / 2));
  const preserveRows = watcher === undefined && checksFit;
  const reserve = (check: VerificationCheck) => {
    const fits = watcher === undefined || used <= budget || check.text.length <= share;
    if (preserveRows || check === priority || (fits && check.expand === undefined)) {
      return check.text.length;
    }
    return check.terminalWatcher ? share : Math.min(check.text.length, floor);
  };
  let spare = available - checks.reduce((total, check) => total + reserve(check), 0);
  // Never shrink complete direct checks to expand another row. When those
  // reservations don't fit, keep the original newest-first cutoff.
  if (spare < 0) {
    return full;
  }
  return checks.map((check) => {
    const allowance = reserve(check) + spare;
    const text =
      allowance > check.text.length ? (check.expand?.(allowance) ?? check.text) : check.text;
    const row = evidenceExcerpt(text, allowance);
    spare = allowance - row.length;
    return row;
  });
}

export function formatVerificationSection(
  heading: string,
  checks: readonly VerificationCheck[],
  other: readonly string[],
  budget: number,
): string {
  if (budget <= heading.length) {
    return "";
  }
  return formatEvidenceSection(
    heading,
    [...fitVerificationChecks(checks, other, budget - heading.length), ...other],
    budget,
  );
}

export function formatEvidenceSection(
  heading: string,
  rows: readonly string[],
  budget: number,
): string {
  let section = heading;
  for (const row of rows) {
    const remaining = budget - section.length - 2;
    if (row.length > remaining) {
      if (remaining >= MIN_RECENT_UPDATE_BUDGET_CHARS) {
        section += `\n\n${evidenceExcerpt(row, remaining)}`;
      }
      break;
    }
    section += `\n\n${row}`;
  }
  return section === heading ? "" : section;
}
