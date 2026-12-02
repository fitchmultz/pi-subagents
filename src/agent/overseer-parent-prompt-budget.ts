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

export function formatEvidenceSection(
  heading: string,
  rows: readonly string[],
  budget: number,
): string {
  let section = heading;
  for (const row of rows) {
    const remaining = budget - section.length - 2;
    if (row.length > remaining) {
      const suffix = "… [excerpt]";
      if (remaining >= MIN_RECENT_UPDATE_BUDGET_CHARS) {
        section += `\n\n${row.slice(0, remaining - suffix.length)}${suffix}`;
      }
      break;
    }
    section += `\n\n${row}`;
  }
  return section === heading ? "" : section;
}
