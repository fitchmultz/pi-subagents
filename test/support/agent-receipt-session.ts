import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Launch } from "../../src/agent/contracts.ts";
import { usageLaunch } from "./agent-launch.ts";
import { assertDefined } from "./assertions.ts";
import { deferCleanup } from "./cleanup.ts";
import { createNativeSessionFixture, type NativeSessionFixture } from "./native-session.ts";

export async function fixture(
  t: TestContext,
  content = "Publish native fixture history",
): Promise<NativeSessionFixture & { manager: SessionManager; file: string; launch: Launch }> {
  const root = mkdtempDisposableSync(path.join(tmpdir(), "pi-agent-receipts-"));
  deferCleanup(t, () => root.remove());
  const manager = SessionManager.create(root.path, path.join(root.path, "sessions"));
  manager.appendMessage({ role: "user", content, timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Fixture history", { timestamp: 2 }));
  const file = manager.getSessionFile();
  assertDefined(file);
  const native = await createNativeSessionFixture({
    cwd: root.path,
    agentDir: root.path,
    sessionManager: manager,
  });
  deferCleanup(t, () => native.dispose());
  const launch = { ...usageLaunch(file), owner: manager.getSessionId() };
  return { ...native, manager, file, launch };
}
