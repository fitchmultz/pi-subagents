export type TokenUnit = "tok" | "token";

/** Format a positive token count compactly (for example `1.5K tok` or `1.5K tokens`). */
export function formatCompactTokens(tokens: number, unit: TokenUnit): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "";
  }
  const pluralUnit = unit === "token" ? "tokens" : "tok";
  // Promote at the first value that would round to 1000.0 in the smaller unit.
  if (tokens >= 999_950_000) {
    return `${(tokens / 1_000_000_000).toFixed(1)}B ${pluralUnit}`;
  }
  if (tokens >= 999_950) {
    return `${(tokens / 1_000_000).toFixed(1)}M ${pluralUnit}`;
  }
  if (tokens >= 999.5) {
    return `${(tokens / 1_000).toFixed(1)}K ${pluralUnit}`;
  }
  const rounded = Math.round(tokens);
  const label = unit === "token" && rounded === 1 ? "token" : pluralUnit;
  return `${rounded} ${label}`;
}

const subCentFormat = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 2,
});

/** Format a positive USD spend compactly (for example `$0.45` or `$0.0025`). */
export function formatCompactUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return "";
  }
  const rounded = costUsd >= 0.01 ? costUsd : Math.round(costUsd * 10_000) / 10_000;
  return `$${rounded.toFixed(rounded >= 0.01 ? 2 : 4)}`;
}

/** Format a positive USD spend for human UI (for example `$0.45` or `0.5¢`). */
export function formatHumanUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return "";
  }
  if (costUsd >= 0.01) {
    return formatCompactUsd(costUsd);
  }
  const cents = subCentFormat.format(costUsd * 100);
  return Number(cents) >= 1 ? formatCompactUsd(0.01) : `${cents}¢`;
}
