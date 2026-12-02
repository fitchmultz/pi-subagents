export const RECENT_UPDATES_MAX_ITEMS = 12;
export const RECENT_UPDATES_MAX_CHARS = 12_000;
export const MIN_RECENT_UPDATE_BUDGET_CHARS = 64;

const ROW_CHARS = Math.floor(RECENT_UPDATES_MAX_CHARS / RECENT_UPDATES_MAX_ITEMS);

export const PARENT_EVIDENCE_BUDGET = {
  recordsPerKind: RECENT_UPDATES_MAX_ITEMS,
  resultChars: ROW_CHARS,
  // Leave most of the row for the result, and up to two rows' worth for peer context.
  targetChars: Math.floor(ROW_CHARS / 2),
  peerChars: ROW_CHARS * 2,
} as const;

export interface VerificationCheck {
  readonly text: string;
  readonly terminalWatcher: boolean;
}

function clipRow(row: string, budget: number): string {
  const suffix = "… [excerpt]";
  return row.length <= budget ? row : `${row.slice(0, budget - suffix.length)}${suffix}`;
}

function fitVerificationChecks(checks: readonly VerificationCheck[], budget: number): string[] {
  const full = checks.map(({ text }) => text);
  const used = checks.reduce((total, { text }) => total + text.length + 2, 0);
  if (used <= budget || checks.length < 2) {
    return full;
  }
  const watcher = checks.find(({ terminalWatcher }) => terminalWatcher);
  if (watcher === undefined) {
    return full;
  }
  // Reserve a complete terminal verdict before sharing the rest among check excerpts.
  // Keep the original observation order; reservation is never evidence of recency.
  const share = Math.floor((budget - watcher.text.length - 2) / (checks.length - 1)) - 2;
  if (share < MIN_RECENT_UPDATE_BUDGET_CHARS) {
    return full;
  }
  return checks.map((check) => (check === watcher ? check.text : clipRow(check.text, share)));
}

export function formatVerificationSection(
  heading: string,
  checks: readonly VerificationCheck[],
  other: readonly string[],
  budget: number,
): string {
  return formatEvidenceSection(
    heading,
    [...fitVerificationChecks(checks, budget - heading.length), ...other],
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
        section += `\n\n${clipRow(row, remaining)}`;
      }
      break;
    }
    section += `\n\n${row}`;
  }
  return section === heading ? "" : section;
}
