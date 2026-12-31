import type { Launch } from "../../src/agent/contracts.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";

export function makeRegressionLaunch(
  overrides: Partial<Launch> & { id: string; rootId?: string; cwd: string; sessionFile: string },
): Launch {
  const id = overrides.id;
  return {
    version: 1,
    id,
    rootId: overrides.rootId ?? id,
    owner: overrides.owner ?? "owner-1",
    cwd: overrides.cwd,
    agentDir: overrides.agentDir ?? overrides.cwd,
    sdk: overrides.sdk ?? packageRoot(),
    entry: overrides.entry ?? runtimeEntry(),
    sessionFile: overrides.sessionFile,
    sessionId: overrides.sessionId ?? "sess-1",
    prompt: overrides.prompt ?? "hello",
    context: overrides.context ?? "fresh",
    provider: overrides.provider ?? "openai",
    model: overrides.model ?? "gpt-5",
    thinking: overrides.thinking ?? "medium",
    trusted: overrides.trusted ?? true,
    createdAt: overrides.createdAt ?? Date.now(),
    ...(overrides.predecessor !== undefined ? { predecessor: overrides.predecessor } : {}),
    ...(overrides.persistent !== undefined ? { persistent: overrides.persistent } : {}),
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(overrides.readOnly !== undefined ? { readOnly: overrides.readOnly } : {}),
  };
}
