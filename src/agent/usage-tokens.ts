import type { Usage } from "@earendil-works/pi-ai";

export function hasTokenUsage(usage: Usage): boolean {
  return (usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite) > 0;
}
