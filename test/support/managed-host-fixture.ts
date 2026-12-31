import assert from "node:assert/strict";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import type { BackgroundWork } from "../../src/agent/background-work.ts";
import {
  attachmentSchema,
  type Attachment,
  type Launch,
  type Result,
} from "../../src/agent/contracts.ts";
import { read, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";

function isBackgroundWork(value: unknown): value is BackgroundWork {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "description" in value &&
    typeof value.description === "string" &&
    "cancel" in value &&
    typeof value.cancel === "function"
  );
}

type SwitchReason = "new" | "resume" | "fork";

interface ManagedWorker {
  sessionFile: string;
  start: (previousSessionFile?: string, reason?: SwitchReason) => Promise<unknown[]>;
  shutdown: (disposition?: string) => Promise<unknown[]>;
  switchShutdown: (reason: SwitchReason, targetSessionFile?: string) => Promise<unknown[]>;
  backgroundWork: () => Promise<BackgroundWork[]>;
}

// Drives the extension through the same events the native fork emits for a managed worker:
// session_start with ctx.managedHost, then session_shutdown with a disposition.
export async function worker(
  t: TestContext,
  sessionId: string,
  managedHost?: { owner: { pid: number }; ready: Promise<boolean> },
): Promise<ManagedWorker> {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [agents],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.at(0);
  assert.ok(extension !== undefined);
  const { handlers } = extension;
  const sessionFile = path.join(getPiAgentDir(), `${sessionId}.jsonl`);
  const ctx = {
    mode: "print",
    managedHost,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getHeader: () => null,
      getBranch: () => [],
      getLeafId: () => null,
    },
  };
  const emit = async (name: string, event: object) => {
    return Promise.all(
      (handlers.get(name) ?? []).map((handler) => handler({ type: name, ...event }, ctx)),
    );
  };
  let open = false;
  // A failed assertion must not leave the scanner timer or a pending attachment behind.
  t.after(async () => {
    if (open) {
      await emit("session_shutdown", { reason: "quit", disposition: "release" });
    }
  });
  return {
    sessionFile,
    start: (previousSessionFile?: string, reason = "new"): Promise<unknown[]> => {
      open = true;
      return emit("session_start", {
        reason: previousSessionFile !== undefined ? reason : "startup",
        previousSessionFile,
      });
    },
    shutdown: (disposition?: string): Promise<unknown[]> => {
      open = false;
      return emit("session_shutdown", { reason: "quit", disposition });
    },
    switchShutdown: (reason: SwitchReason, targetSessionFile?: string): Promise<unknown[]> => {
      open = false;
      return emit("session_shutdown", { reason, targetSessionFile });
    },
    backgroundWork: async (): Promise<BackgroundWork[]> => {
      const results = await emit("background_work", {});
      const items: BackgroundWork[] = [];
      for (const result of results) {
        if (
          typeof result === "object" &&
          result !== null &&
          "work" in result &&
          Array.isArray(result.work)
        ) {
          for (const entry of result.work) {
            if (isBackgroundWork(entry)) {
              items.push(entry);
            }
          }
        }
      }
      return items;
    },
  };
}
export const attachment = (sessionId: string): Attachment | undefined =>
  read(
    path.join(getPiAgentDir(), "sessions", "agent-runs", sessionId, "attachment.json"),
    attachmentSchema,
  );
export function writeLaunch(base: string, owner: string, id: string, name?: string): Launch {
  const dir = runDirectory(base, id);
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    sdk: process.cwd(),
    entry: path.join(process.cwd(), "src/agent/index.ts"),
    sessionFile: path.join(dir, "child.jsonl"),
    sessionId: `child-${id}`,
    prompt: "test run",
    context: "fresh",
    provider: "test",
    model: "test-model",
    thinking: "off",
    trusted: true,
    ...(name !== undefined ? { name } : {}),
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch);
  return launch;
}
export function writeSettledResult(base: string, launch: Launch): void {
  const result: Result = {
    id: launch.id,
    owner: launch.owner,
    status: "completed",
    endedAt: launch.createdAt + 10,
  };
  write(path.join(runDirectory(base, launch.id), "result.json"), result);
}
