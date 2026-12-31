import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { resolveContinuationTarget } from "../../src/agent/launch.ts";
import { Parking } from "../../src/agent/parking.ts";
import { write } from "../../src/agent/storage.ts";
import { text } from "../support/assertions.ts";
import { installMultiModelProvider } from "../support/agent-continue-model-provider.ts";

const astra = "chatgpt-rotate/gpt-6.3-astra";

nodeTest(
  "Parking skips stale parked state on explicit model change, preserves drift checks, and validates deadlines against the journal tip",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "park-model-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "cwd");
    const base = path.join(root, "runs");
    const runId = "run-root";
    const dir = path.join(base, runId);
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    installMultiModelProvider(agentDir);

    const sdk = await loadSDK(packageRoot());
    const writeWorking = sdk.writeWorkingSession;
    const canPark =
      typeof writeWorking === "function" &&
      typeof sdk.readWorkingSession === "function" &&
      typeof sdk.openWorkingSession === "function";

    const services = await createAgentSessionServices({ cwd, agentDir });
    const carbonModel = services.modelRuntime.getModel("google", "gemini-4-carbon");
    const astraModel = services.modelRuntime.getModel("chatgpt-rotate", "gpt-6.3-astra");
    assert.ok(carbonModel && astraModel);
    const manager = SessionManager.create(cwd, dir);
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      model: carbonModel,
      thinkingLevel: "low",
    });
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile !== undefined);
    // Put a hosted deadline for Astra at the physical journal tip, then branch back
    // before parking so the parked cut excludes the deadline while the journal tip keeps it.
    const rootEntryId = manager.appendMessage({
      role: "user",
      content: "Before branch",
      timestamp: Date.now(),
    });
    const hostedReply = {
      ...fauxAssistantMessage("Hosted reply"),
      api: astraModel.api,
      provider: astraModel.provider,
      model: astraModel.id,
      persistentDeadline: { deadline: "2030-01-01T00:00:00Z", reason: "activated" as const },
    };
    const tipEntryId = manager.appendMessage(hostedReply);
    const stateFile = path.join(fs.realpathSync(dir), "working-stale.json");
    try {
      if (canPark) {
        manager.branch(rootEntryId);
        type Hold = {
          readonly state: Parameters<typeof writeWorking>[1];
          readonly release: () => Promise<void>;
        };
        const isParkable = (
          value: unknown,
        ): value is { acquireWorkingSession: (options: object) => Promise<Hold> } =>
          typeof value === "object" &&
          value !== null &&
          "acquireWorkingSession" in value &&
          typeof Reflect.get(value, "acquireWorkingSession") === "function";
        assert.ok(isParkable(session));
        const hold = await session.acquireWorkingSession({
          boundary: "settled",
          entries: "journal",
        });
        try {
          assert.equal(hold.state.leafId, rootEntryId);
          writeWorking(stateFile, hold.state);
        } finally {
          await hold.release();
        }
      } else {
        fs.writeFileSync(stateFile, "{}\n");
      }
    } finally {
      await Promise.try(session.dispose.bind(session));
    }

    const sessionId = manager.getSessionId();
    const makeLaunch = (
      id: string,
      provider: string,
      model: string,
      predecessor?: string,
    ): Launch => ({
      version: 1,
      id,
      rootId: runId,
      ...(predecessor !== undefined ? { predecessor } : {}),
      owner: "owner-1",
      cwd,
      agentDir,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile,
      sessionId,
      prompt: "Task",
      context: "fresh",
      provider,
      model,
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    });
    const initial = makeLaunch(runId, "google", "gemini-4-carbon");
    const switched = makeLaunch("run-switched", "google", "gemini-4-neon", runId);
    const sameModel = makeLaunch("run-same", "google", "gemini-4-carbon", runId);
    write(path.join(dir, "launch.json"), initial);
    write(path.join(base, switched.id, "launch.json"), switched);
    write(path.join(base, sameModel.id, "launch.json"), sameModel);

    const stateBytes = fs.readFileSync(stateFile);
    const digest = createHash("sha256").update(stateBytes).digest("hex");
    const writeParked = (includeModel: boolean) => {
      fs.writeFileSync(stateFile, stateBytes);
      write(path.join(dir, "parked.json"), {
        token: "stale",
        cwd,
        ...(includeModel ? { provider: "google", model: "gemini-4-carbon" } : {}),
        state: stateFile,
        digest,
        sessionId,
        leafId: rootEntryId,
      });
    };

    writeParked(true);
    if (canPark) {
      await assert.rejects(
        resolveContinuationTarget(base, initial, { model: astra }),
        /persistent: true.*context: "fresh"/,
      );
      // Same launch model keeps parked state so assertLaunchModel can catch silent drift.
      const sameParking = new Parking(base, sameModel, "tok-same", sdk);
      assert.equal(sameParking.open().getLeafId(), rootEntryId);
      assert.ok(sameParking.saved !== undefined);
      assert.equal(sameParking.preservesParkedCut, true);
    } else {
      assert.throws(
        () => new Parking(base, sameModel, "tok-same", sdk).open(),
        /Parked working state needs the Pi fork that saved it/,
      );
    }

    // Explicit model change skips stale parked state and opens the journal tip cleanly.
    const switchedParking = new Parking(base, switched, "tok-switched", sdk);
    assert.equal(switchedParking.open().getLeafId(), tipEntryId);
    assert.equal(switchedParking.saved, undefined);
    assert.equal(switchedParking.preservesParkedCut, false);
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), true);
    switchedParking.adopt();
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), false);
    assert.equal(fs.existsSync(stateFile), false);

    // Legacy parked.json without provider/model falls back to comparing predecessor launch.
    writeParked(false);
    const legacySwitched = new Parking(base, switched, "tok-legacy", sdk);
    assert.equal(legacySwitched.open().getLeafId(), tipEntryId);
    assert.equal(legacySwitched.saved, undefined);
  },
);
