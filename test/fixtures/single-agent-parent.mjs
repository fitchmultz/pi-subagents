import { loadSDK } from "../../src/agent/host.ts";
import { loadNativeAI } from "../support/native-host.ts";
import { registeredSession } from "../support/native-readiness.ts";
import { prepareFixture, readSeed } from "./single-agent-parent/fixture-setup.mjs";
import { createHarness } from "./single-agent-parent/harness.mjs";
import { openParentSession } from "./single-agent-parent/parent-session.mjs";
import { background } from "./single-agent-parent/phases-background.mjs";
import {
  bash,
  bashBeforeRegistration,
  coldStop,
  customBash,
  resumeStoppedBash,
} from "./single-agent-parent/phases-bash.mjs";
import {
  coldActorStop,
  coldContinue,
  parallelColdContinue,
} from "./single-agent-parent/phases-cold-actor.mjs";
import {
  cancellation,
  continuation,
  dispose,
  generation,
  verifyLineage,
} from "./single-agent-parent/phases-continuation.mjs";
import {
  cwdContinueOverride,
  cwdPlacement,
  invalidCwd,
} from "./single-agent-parent/phases-cwd.mjs";
import {
  inspectSiblings,
  malformedSibling,
  verifyInventory,
} from "./single-agent-parent/phases-inventory.mjs";
import {
  attachmentRefusal,
  delegateCancelAfterPreparation,
  launchBurst,
  launchPreSpawn,
  launchPreparation,
  stopBeforeAdmission,
} from "./single-agent-parent/phases-launch-preparation.mjs";
import { modelSelection, verifyNativeThinking } from "./single-agent-parent/phases-models.mjs";
import { park, parkIdleSiblings } from "./single-agent-parent/phases-parking.mjs";
import { delegateReadOnly, toolExposure, trust } from "./single-agent-parent/phases-policy.mjs";
import { commandPolling, droppedHints } from "./single-agent-parent/phases-polling.mjs";
import { busyQueueBoundary, queue } from "./single-agent-parent/phases-queue.mjs";
import {
  crashReceipt,
  foreignOwner,
  interruptedNotice,
  receiptMutation,
  reopenReceipt,
  verifyReceipt,
} from "./single-agent-parent/phases-receipts.mjs";
import {
  earlyGuidance,
  extensionHandleExit,
  sdkProfiles,
  startupDeath,
} from "./single-agent-parent/phases-startup.mjs";
import { accountingLf, reopenUsage, usage } from "./single-agent-parent/phases-usage.mjs";
import { createRunDetails, readValidated } from "./single-agent-parent/records.mjs";
import { createTelemetry } from "./single-agent-parent/telemetry.mjs";
import { installLostWatchHints } from "./single-agent-watch-hints.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @import * as Storage from "../../src/agent/storage.ts" */

const [root = "", repo = "", sdkRoot = "", phase = ""] = process.argv.slice(2);
const paths = prepareFixture(root, repo, sdkRoot, phase);
if (phase === "dropped-hints") {
  installLostWatchHints(root);
}
const { cwd, exposure } = paths;
const sdk = await loadSDK(sdkRoot);
const nativeAI = await loadNativeAI(sdkRoot);
/** @type {typeof import("../../src/agent/index.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const agentModule = await import(pathToFileURL(path.join(repo, "dist/agent/index.js")).href);
const agents = agentModule.default;
// These modules are already dependencies of the compiled entry; keep one typed namespace per artifact.
/** @type {typeof import("../../src/agent/process.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { ensureActor, ownIdentity } = await import(
  pathToFileURL(path.join(repo, "dist/agent/process.js")).href
);
/** @type {typeof import("../../src/pi-intercom/session-targets.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { nativePeerId } = await import(
  pathToFileURL(path.join(repo, "dist/pi-intercom/session-targets.js")).href
);
/** @type {typeof Storage} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { enqueue, write } = await import(
  pathToFileURL(path.join(repo, "dist/agent/storage.js")).href
);
/** @type {typeof import("../../src/pi-intercom/index.ts") | undefined} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const intercomModule = ["park-wake-outcome", "park-sdk-outcome"].includes(phase)
  ? await import(pathToFileURL(path.join(repo, "dist/pi-intercom/index.js")).href)
  : undefined;
const intercom = intercomModule?.default;
const { seed, seedFile } = readSeed(root);
const parent = await openParentSession({
  ...paths,
  root,
  repo,
  sdkRoot,
  phase,
  sdk,
  seed,
  nativeAI,
  agents,
  intercom,
});
const { manager, session, runtime, errors, getNetworkRequests } = parent;
/** Use the owning launch contract after clearing inherited child-host environment. */
const {
  attachmentSchema: AttachmentSchema,
  launchSchema: LaunchSchema,
  telemetrySchema: TelemetrySchema,
  wakeFailureSchema,
} = await import("../../src/agent/contracts.ts");
const details = createRunDetails(TelemetrySchema);
const { fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } = nativeAI;
const harness = createHarness({
  ...parent,
  ...details,
  agentDir: paths.agentDir,
  fauxAssistantMessage,
});
const { runDir } = harness;
const telemetry = createTelemetry(root);
const { requests } = telemetry;

const childRegistered = async (/** @type {string} */ id) => {
  /** @type {typeof import("../../src/pi-intercom/broker/client.ts")} */
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
  const { IntercomClient } = await import(
    pathToFileURL(path.join(repo, "dist/pi-intercom/broker/client.js")).href
  );
  const probe = new IntercomClient();
  try {
    return await registeredSession(
      probe,
      readValidated(LaunchSchema, path.join(runDir(id), "launch.json")).sessionId,
      {
        observer: {
          name: "registration-probe",
          cwd,
          model: "none",
          rootSessionId: manager.getSessionId(),
        },
        timeoutMs: 15000,
      },
    );
  } finally {
    await probe.disconnect();
  }
};

const fixture = {
  ...paths,
  ...parent,
  ...details,
  ...harness,
  ...telemetry,
  root,
  repo,
  sdkRoot,
  phase,
  sdk,
  seed,
  seedFile,
  agents,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  ensureActor,
  ownIdentity,
  nativePeerId,
  enqueue,
  write,
  AttachmentSchema,
  LaunchSchema,
  wakeFailureSchema,
  childRegistered,
};
/** @typedef {typeof fixture} Fixture */

try {
  if (phase.startsWith("startup-death")) {
    await startupDeath(fixture);
  } else if (phase === "early-guidance") {
    await earlyGuidance(fixture);
  } else if (phase === "interrupted-notice") {
    await interruptedNotice(fixture);
  } else if (phase === "sdk-profiles") {
    await sdkProfiles(fixture);
  } else if (phase === "malformed-sibling") {
    await malformedSibling(fixture);
  } else if (phase === "inspect-siblings") {
    await inspectSiblings(fixture);
  } else if (phase === "launch-burst") {
    await launchBurst(fixture);
  } else if (phase.startsWith("launch-preparation-")) {
    await launchPreparation(fixture);
  } else if (phase === "command-polling") {
    await commandPolling(fixture);
  } else if (phase === "dropped-hints") {
    await droppedHints(fixture);
  } else if (phase === "inventory") {
    await verifyInventory(fixture);
  } else if (
    phase === "model-selection" ||
    phase === "thinking-selection" ||
    phase === "thinking-clamping"
  ) {
    await modelSelection(fixture, phase);
  } else if (phase === "thinking") {
    await verifyNativeThinking(fixture);
  } else if (phase === "seed" || phase === "receipt" || phase === "receipt-sessionless") {
    await verifyReceipt(fixture);
  } else if (phase === "park-idle-siblings") {
    await parkIdleSiblings(fixture);
  } else if (phase.startsWith("park")) {
    await park(fixture);
  } else if (phase.startsWith("crash-")) {
    await crashReceipt(fixture);
  } else if (phase === "resume" || phase === "reopen") {
    await reopenReceipt(fixture);
  } else if (phase === "bash-before-registration") {
    await bashBeforeRegistration(fixture);
  } else if (
    phase === "bash-seed" ||
    phase === "bash-seed-paused" ||
    phase === "bash-parent-reuse" ||
    phase.startsWith("bash-shutdown-")
  ) {
    await bash(fixture);
  } else if (phase === "cold-actor-stop") {
    await coldActorStop(fixture);
  } else if (phase === "cold-stop") {
    await coldStop(fixture);
  } else if (phase === "resume-stopped-bash") {
    await resumeStoppedBash(fixture);
  } else if (phase === "foreign" || phase === "fork-owner") {
    await foreignOwner(fixture);
  } else if (phase === "cold-continue") {
    await coldContinue(fixture);
  } else if (phase === "queue-busy-boundary") {
    await busyQueueBoundary(fixture);
  } else if (
    [
      "queue-drop-sessionless",
      "queue-drop-two",
      "queue-retain",
      "queue-retain-one",
      "queue-steer",
    ].includes(phase)
  ) {
    await queue(fixture);
  } else if (phase.startsWith("cwd-invalid-")) {
    await invalidCwd(fixture);
  } else if (phase === "delegate-read-only") {
    await delegateReadOnly(fixture);
  } else if (phase === "launch-pre-spawn") {
    await launchPreSpawn(fixture);
  } else if (phase === "cwd" || phase === "cwd-reopen") {
    await cwdPlacement(fixture);
  } else if (phase === "cwd-continue-override") {
    await cwdContinueOverride(fixture);
  } else if (phase === "custom-bash") {
    await customBash(fixture);
  } else if (phase === "trust") {
    await trust(fixture);
  } else if (phase === "receipt-mutation") {
    await receiptMutation(fixture);
  } else if (phase === "accounting-lf") {
    await accountingLf(fixture);
  } else if (phase === "usage-reopen") {
    await reopenUsage(fixture);
  } else if (phase === "usage") {
    await usage(fixture);
  } else if (phase === "stop-before-admission") {
    await stopBeforeAdmission(fixture);
  } else if (phase === "delegate-cancel-after-preparation") {
    await delegateCancelAfterPreparation(fixture);
  } else if (phase === "attachment-refusal") {
    await attachmentRefusal(fixture);
  } else if (phase === "extension-handle-exit") {
    await extensionHandleExit(fixture);
  } else if (phase === "cancellation") {
    await cancellation(fixture);
  } else if (phase === "dispose") {
    await dispose(fixture);
  } else if (phase === "parallel-cold-continue") {
    await parallelColdContinue(fixture);
  } else if (phase === "generation" || phase === "late-guidance") {
    await generation(fixture);
  } else if (exposure !== undefined) {
    await toolExposure(fixture, exposure);
  } else if (phase.startsWith("background-")) {
    await background(fixture);
  } else if (phase === "lineage") {
    await verifyLineage(fixture);
  } else if (phase === "continuation") {
    await continuation(fixture);
  } else {
    throw new Error(`Unknown phase ${phase}`);
  }
  assert.deepEqual(errors, []);
  assert.equal(getNetworkRequests(), 0);
} finally {
  try {
    await session.abort();
  } finally {
    await runtime.dispose();
  }
  fs.writeFileSync(
    path.join(root, `${phase}-evidence.json`),
    JSON.stringify({
      pid: process.pid,
      errors,
      networkRequests: getNetworkRequests(),
      entries: manager.getEntries(),
      requests: requests(),
    }),
  );
}
