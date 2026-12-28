export type TokenUnit = "tok" | "token";

/** Format a positive token count compactly (for example `1.5K tok` or `1.5K tokens`). */
export function formatCompactTokens(tokens: number, unit: TokenUnit): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "";
  }
  const pluralUnit = unit === "token" ? "tokens" : "tok";
  if (tokens >= 1_000_000_000) {
    return `${(tokens / 1_000_000_000).toFixed(1)}B ${pluralUnit}`;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M ${pluralUnit}`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K ${pluralUnit}`;
  }
  const rounded = Math.round(tokens);
  const label = unit === "token" && rounded === 1 ? "token" : pluralUnit;
  return `${rounded} ${label}`;
}

/** Format a positive USD spend compactly (for example `$0.45` or `$0.0025`). */
export function formatCompactUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return "";
  }
  return costUsd >= 0.01 ? `$${costUsd.toFixed(2)}` : `$${costUsd.toFixed(4)}`;
}
