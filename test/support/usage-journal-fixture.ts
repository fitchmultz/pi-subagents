import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import { deferCleanup } from "./cleanup.ts";

export function usageTempDir(t: TestContext): string {
  const dir = mkdtempDisposableSync(join(tmpdir(), "usage-"));
  deferCleanup(t, () => dir.remove());
  return dir.path;
}

export function writeUsageJournal(
  file: string,
  entries: readonly object[],
  finalNewline = true,
): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    entries.map((entry) => JSON.stringify(entry)).join("\n") + (finalNewline ? "\n" : ""),
  );
}

export function makeUsage(
  overrides: Partial<Omit<Usage, "cost">> & { readonly cost?: Partial<Usage["cost"]> } = {},
): Usage {
  const { cost, ...tokens } = overrides;
  const { input = 100, output = 50, cacheRead = 20, cacheWrite = 10 } = tokens;
  const parts = { input: 0.01, output: 0.02, cacheRead: 0.005, cacheWrite: 0.005, ...cost };
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    ...tokens,
    cost: { total: parts.input + parts.output + parts.cacheRead + parts.cacheWrite, ...parts },
  };
}

interface FixtureAssistantEntry {
  readonly type: "message";
  readonly id: string;
  readonly checkpoint: boolean | undefined;
  readonly message: {
    readonly role: "assistant";
    readonly provider: string;
    readonly model: string;
    readonly responseModel: string | undefined;
    readonly usage: Usage;
  };
}

export function assistantUsageEntry(
  id: string,
  usage: Usage | (Usage & Record<string, unknown>),
  options: {
    readonly provider?: string;
    readonly model?: string;
    readonly responseModel?: string;
    readonly checkpoint?: boolean;
  } = {},
): FixtureAssistantEntry {
  const { checkpoint, provider = "anthropic", model = "claude-sonnet", responseModel } = options;
  return {
    type: "message",
    id,
    checkpoint,
    message: { role: "assistant", provider, model, responseModel, usage },
  };
}
