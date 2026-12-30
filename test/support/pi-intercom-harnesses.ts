import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { waitForValue } from "./native-readiness.ts";

export function sampleCodexSession(): SessionInfo {
  return {
    id: externalPeerId("codex", "01a276bb-c431-7c22-a1c2-404e43308592"),
    name: "codex-demo",
    cwd: "/tmp/demo",
    model: "codex (gpt-6.3-astra)",
    status: "idle",
  };
}

export const waitFor = <T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5000,
): Promise<T> => waitForValue(predicate, timeoutMs, 10);
