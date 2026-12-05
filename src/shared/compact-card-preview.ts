export const COMPACT_PREVIEW_LINES = 4;

export function omittedLinesHint(count: number, expandHint?: string): string {
  return `… ${count} more lines${expandHint === undefined ? "" : ` · ${expandHint}`}`;
}
