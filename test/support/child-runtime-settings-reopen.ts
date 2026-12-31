import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { childRuntime, prepareChildServices } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { usageLaunch } from "./agent-launch.ts";
import { park, type OpenedReadOnlyChild } from "./child-runtime-read-only.ts";

export async function reopenWithSettings(
  t: TestContext,
  child: OpenedReadOnlyChild,
  initiallyReadOnly: boolean,
  settings: Parameters<OpenedReadOnlyChild["session"]["settingsManager"]["applyOverrides"]>[0],
): Promise<OpenedReadOnlyChild> {
  let readOnly = initiallyReadOnly;
  let childPi: OpenedReadOnlyChild["pi"] | undefined;
  const { root, sdk, sessionFile } = child;
  const saved = await park(child);
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
  const sessionManager =
    saved === undefined || sdk.openWorkingSession === undefined
      ? sdk.SessionManager.open(sessionFile)
      : sdk.openWorkingSession(saved);
  const launch: Launch = {
    ...usageLaunch(sessionFile),
    cwd,
    agentDir,
    sdk: packageRoot(),
    entry: runtimeEntry(),
    sessionId: sessionManager.getSessionId(),
    context: "fresh",
    provider: "ro-schema-fixture",
    model: "test-model",
    thinking: "off",
    trusted: true,
    ...(readOnly ? { readOnly: true } : {}),
  };
  const prepared = await prepareChildServices(sdk, launch, saved);
  const runtime = await sdk.createAgentSessionRuntime(
    childRuntime(
      sdk,
      launch,
      {
        directory: root,
        token: "settings-reopen",
        activeLaunch: () => ({ ...launch, readOnly }),
        saved,
        started: (pi) => {
          childPi = pi;
        },
        tool: () => undefined,
      },
      prepared,
    ),
    { cwd, agentDir, sessionManager },
  );
  t.after(() => runtime.dispose());
  // The fork restores the old working settings during creation. Apply the change
  // before session_start reconciles the restored tools for the first time.
  if (saved !== undefined) {
    runtime.session.settingsManager.applyOverrides(settings);
  }
  await runtime.session.bindExtensions({ mode: "print" });
  assert.ok(childPi !== undefined);
  return {
    ...child,
    session: runtime.session,
    pi: childPi,
    setReadOnly: (value: boolean): void => {
      readOnly = value;
    },
  };
}
