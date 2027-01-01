import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { loadSDK, packageRoot, type WorkingState } from "../../src/agent/host.ts";
import { ParkedChildren, Parking } from "../../src/agent/parking.ts";
import { pendingActorReset } from "../../src/agent/run-state.ts";
import { wakeActor } from "../../src/agent/process.ts";
import { successor, write } from "../../src/agent/storage.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { fixture, parkedFixture } from "../support/agent-parking-fixture.ts";

function recordFileReads(t: TestContext) {
  const readFile = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return readFile;
}

nodeTest(
  "parked lookup skips damaged and foreign siblings and stops at the matching run",
  async (t) => {
    const { base, launch, runDir } = fixture(t);
    const file = path.join(runDir, "launch.json");
    const peer = nativePeerId(launch.sessionId);
    const children = new ParkedChildren(() => ({ base, owner: launch.owner }), t.signal);
    const sibling = (id: string) => path.join(base, id, "launch.json");
    const unusedSDK = path.join(base, "unused-sdk");
    const last = sibling("z-later");
    const sdk = fs.realpathSync(packageRoot());
    const manifest = path.join(sdk, "package.json");
    const unusedManifest = path.join(unusedSDK, "package.json");
    fs.mkdirSync(unusedSDK);
    fs.copyFileSync(manifest, unusedManifest);
    fs.mkdirSync(path.dirname(sibling("a-broken")));
    fs.writeFileSync(sibling("a-broken"), "{broken");
    write(sibling("b-foreign"), { ...launch, id: "b-foreign", owner: "another-owner" });
    write(sibling("c-mismatch"), launch);
    write(sibling("d-unrelated"), {
      ...launch,
      id: "d-unrelated",
      sessionId: "other-session",
      sdk: unusedSDK,
    });
    write(last, { ...launch, id: "z-later" });
    write(file, { ...launch, sdk });
    const open = t.mock.method(fs, "openSync");
    const readFile = recordFileReads(t);

    assert.equal(await children.history(peer), undefined);
    const wake = await children.wake(peer);
    assert.equal(wake.status, "failed");
    assert.match(wake.reason, /No parked working state for this configuration/);
    assert.ok(open.mock.calls.some(({ arguments: [name] }) => name === file));
    assert.ok(!open.mock.calls.some(({ arguments: [name] }) => name === last));
    assert.deepEqual(
      readFile.mock.calls
        .map(({ arguments: [name] }) => name)
        .filter((name) => name === manifest || name === unusedManifest),
      [],
      "looking up history and rejecting an unparked wake do not resolve either SDK",
    );
    fs.writeFileSync(path.join(runDir, "parked.json"), "{broken");
    await assert.rejects(children.history(peer), /Invalid JSON file .*parked\.json/);
    fs.unlinkSync(path.join(runDir, "parked.json"));
    write(file, { ...launch, sdk, prompt: 1 });
    await assert.rejects(children.history(peer), /prompt/);
  },
);

nodeTest("parked history follows the saved leaf's branch in root-to-leaf order", async (t) => {
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  if (!sdk.writeWorkingSession) {
    t.skip("native working-session parking requires Fitch Pi");
    return;
  }
  const { agentDir, base, cwd, runDir } = fixture(t);
  const manager = sdk.SessionManager.create(cwd, runDir);
  const native = await createNativeSessionFixture({ cwd, agentDir, sessionManager: manager });
  t.after(() => native.dispose());
  const initialBranch = manager.getBranch().map(({ id }) => id);
  const root = manager.appendMessage({ role: "user", content: "Root", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Discarded branch"));
  manager.branch(root);
  const middle = manager.appendMessage(fauxAssistantMessage("Retained branch"));
  const leaf = manager.appendMessage({ role: "user", content: "Leaf", timestamp: 2 });
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile !== undefined);
  const launch = {
    ...usageLaunch(sessionFile),
    agentDir,
    cwd,
    sdk: sdkRoot,
    sessionId: manager.getSessionId(),
  };
  const token = "captured-branch";
  const state = path.join(runDir, `working-${token}.json`);
  const canCapture = (
    session: object,
  ): session is {
    readonly acquireWorkingSession: (options: {
      boundary: "settled";
      entries: "journal";
    }) => Promise<{
      readonly state: WorkingState;
      readonly release: () => Promise<void>;
    }>;
  } => "acquireWorkingSession" in session && typeof session.acquireWorkingSession === "function";
  assert.ok(canCapture(native.session));
  const hold = await native.session.acquireWorkingSession({
    boundary: "settled",
    entries: "journal",
  });
  try {
    sdk.writeWorkingSession(state, hold.state);
  } finally {
    await hold.release();
  }
  write(path.join(runDir, "launch.json"), launch);
  write(path.join(runDir, "parked.json"), {
    token,
    cwd,
    state,
    sessionId: launch.sessionId,
    leafId: leaf,
    digest: createHash("sha256").update(fs.readFileSync(state)).digest("hex"),
  });
  const children = new ParkedChildren(() => ({ base, owner: launch.owner }), t.signal);
  const history = await children.history(nativePeerId(launch.sessionId));
  assert.ok(history);
  assert.deepEqual(
    history.getBranch().map(({ id }) => id),
    [...initialBranch, root, middle, leaf],
  );
});

nodeTest(
  "fast between-tick turn reclaims the warm slot while journal-only entries do not",
  async (t) => {
    const sdk = await loadSDK(packageRoot());
    if (typeof sdk.writeWorkingSession !== "function") {
      t.skip("native working-session parking requires Fitch Pi");
      return;
    }
    const { agentDir, base, cwd, launch } = fixture(t);
    const older = await createNativeSessionFixture({ cwd, agentDir });
    const newer = await createNativeSessionFixture({ cwd, agentDir });
    t.after(async () => {
      await older.dispose();
      await newer.dispose();
    });
    const markerDir = path.join(agentDir, "sessions", ".agent-idle");
    const lastIdleToken = () => {
      const files = fs.readdirSync(markerDir).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 1, "one last-idle hint per owner");
      const [file] = files;
      assert.ok(file !== undefined);
      const value: unknown = JSON.parse(fs.readFileSync(path.join(markerDir, file), "utf8"));
      assert.ok(isRecord(value) && typeof value["token"] === "string");
      return value["token"];
    };
    const parkingOlder = new Parking(base, launch, "token-older", sdk);
    const parkingNewer = new Parking(base, launch, "token-newer", sdk);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(lastIdleToken(), "token-older");
    assert.equal(parkingNewer.eligible(newer.session, false), false);
    assert.equal(lastIdleToken(), "token-newer");

    // A full turn settles between runner checks, so neither busy nor !isIdle is observed.
    older.faux.setResponses([fauxAssistantMessage("FAST_TURN_DONE")]);
    await older.session.prompt("FAST_TURN", { expandPromptTemplates: false });
    assert.equal(older.session.isIdle, true);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(lastIdleToken(), "token-older", "the newly active sibling reclaims the warm slot");
    assert.equal(
      parkingNewer.eligible(newer.session, false),
      true,
      "the reclaimed warm slot displaces the newer sibling",
    );

    // A journal-only entry changes the leaf but not the conversation; it cannot reclaim.
    const newerAgain = new Parking(base, launch, "token-newer-again", sdk);
    assert.equal(newerAgain.eligible(newer.session, false), false);
    assert.equal(lastIdleToken(), "token-newer-again");
    const leaf = older.session.sessionManager.getLeafId();
    const messageCount = older.session.messages.length;
    older.session.sessionManager.appendCustomEntry("park-journal-only", { at: 1 });
    assert.notEqual(older.session.sessionManager.getLeafId(), leaf);
    assert.equal(older.session.messages.length, messageCount);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(
      lastIdleToken(),
      "token-newer-again",
      "journal-only entry cannot steal the warm slot",
    );
    assert.equal(
      parkingOlder.eligible(older.session, false),
      true,
      "the displaced sibling still parks after the journal-only entry",
    );
  },
);

nodeTest(
  "a settled startup failure cannot turn an unadmitted move into a same-project wake",
  async (t) => {
    const { agentDir, base, launch: initial, runDir } = fixture(t);
    const sdkRoot = fs.realpathSync(packageRoot());
    const launch = { ...initial, sdk: sdkRoot };
    parkedFixture(runDir, launch);
    const move = successor(base, launch, "move", { cwd: agentDir });
    assert.ok(move);
    write(path.join(base, move.id, "result.json"), {
      id: move.id,
      owner: move.owner,
      status: "failed",
      endedAt: Date.now(),
    });
    const retry = successor(base, move, "retry");
    assert.ok(retry);
    const sdk = await loadSDK(sdkRoot);
    fs.writeFileSync(
      launch.sessionFile,
      JSON.stringify({
        type: "session",
        version: 3,
        id: launch.sessionId,
        timestamp: new Date().toISOString(),
        cwd: launch.cwd,
      }) + "\n",
    );
    assert.equal(pendingActorReset(base, move), true);
    assert.equal(pendingActorReset(base, retry), true);
    const readFile = recordFileReads(t);
    await assert.rejects(wakeActor(base, launch), /No parked working state/);
    assert.ok(
      !readFile.mock.calls.some(
        ({ arguments: [name] }) => name === path.join(sdkRoot, "package.json"),
      ),
      "a successor with a pending cwd reset does not resolve its SDK",
    );
    const parking = new Parking(base, retry, "retry", sdk);
    assert.equal(parking.open().getCwd(), agentDir);
    assert.equal(parking.saved, undefined);
  },
);

nodeTest("adopting a journal removes orphaned snapshots in the actor directory", async (t) => {
  const { base, launch, runDir } = fixture(t);
  const sdk = await loadSDK(packageRoot());
  const manager = sdk.SessionManager.create(launch.cwd, runDir);
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  const parking = new Parking(base, { ...launch, sessionFile: file }, "generation", sdk);
  assert.equal(parking.preservesParkedCut, true);
  parking.open();
  assert.equal(parking.preservesParkedCut, false);
  parking.adopt();
  assert.equal(fs.existsSync(orphan), false);
});
