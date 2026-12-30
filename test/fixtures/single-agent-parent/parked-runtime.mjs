import { runtimeEntry } from "../../../src/agent/host.ts";
import { readMessageText } from "../../../src/shared/message-text.ts";
import { hasErrorCode, isRecord, recordAt } from "../../../src/shared/unknown.ts";
import { contentText } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  ActorIdentitySchema,
  ParkedAuthoritySchema,
  ParkedRunSchema,
  parseJournalLine,
  parseValidated,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import { arr, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** Intercom entries in a child journal. */
const IntercomJournalEntrySchema = obj(
  {
    type: opt(str()),
    customType: opt(str()),
    content: str(),
    details: obj(
      {
        from: obj({ id: str(), cwd: str(), model: str() }, { open: true }),
        message: obj({ id: str(), timestamp: num() }, { open: true }),
        textStart: int({ minimum: 0 }),
        textEnd: int({ minimum: 0 }),
        stage: opt(oneOf(["queued", "native"])),
        receivedAt: opt(num()),
      },
      { open: true },
    ),
  },
  { open: true },
);

/** @param {Fixture} fixture */
export function parkedRuntime(fixture) {
  const {
    LaunchSchema,
    call,
    ensureActor,
    getAgentAPI,
    nativePeerId,
    nativeStarts,
    ownIdentity,
    phase,
    repo,
    root,
    runDetails,
    runDir,
    runsTool,
    sdk,
    sdkLink,
    sdkRoot,
    wakeFailureSchema,
    write,
  } = fixture;
  /** Parked authority is the digest of every saved byte, read without waking the child. */
  async function parkedAuthority(/** @type {string} */ parked, /** @type {string} */ id) {
    if (phase === "park-pruned") {
      await pruneParkedFixture(parked, id);
      return;
    }
    if (phase !== "park") {
      return;
    }
    const authority = readValidated(ParkedAuthoritySchema, parked);
    const original = fs.readFileSync(authority.state);
    assert.equal(authority.digest, createHash("sha256").update(original).digest("hex"));
    const snapshot = parseValidated(
      obj({ journal: obj({ entryCount: int() }, { open: true }) }, { open: true }),
      original.toString("utf8"),
    );
    assert.ok(snapshot.journal.entryCount > 0);
    assert.equal(Object.hasOwn(snapshot, "entries"), false);
    assert.ok(
      original.length < 96 * 1024,
      "the save must not duplicate the journal's large entries",
    );
    /** @type {unknown} */
    const parkingModule = await import(
      pathToFileURL(path.join(repo, "dist/shared/parking.js")).href
    );
    assert.ok(isRecord(parkingModule));
    const { PARKED_HISTORY } = parkingModule;
    assert.ok(typeof PARKED_HISTORY === "string");
    const history = () => {
      /** @type {Promise<{ getBranch: () => unknown }> | { getBranch: () => unknown } | undefined} */
      let found;
      const agentAPI = getAgentAPI();
      assert.ok(agentAPI !== undefined, "expected the parent extension API");
      agentAPI.events.emit(PARKED_HISTORY, {
        peer: nativePeerId(authority.sessionId),
        reply: (
          /** @type {Promise<{ getBranch: () => unknown }> | { getBranch: () => unknown } | undefined} */ reply,
        ) => {
          found = reply;
        },
      });
      assert.ok(found !== undefined, "expected a history reply");
      return found;
    };
    const starts = () => nativeStarts().length;
    assert.match(JSON.stringify((await history()).getBranch()), /CHILD_LITERAL_RESULT:PARK_FIRST/);
    // Pad with valid JSON whitespace to exercise the whole-file digest across multiple read chunks.
    const padded = Buffer.concat([original, Buffer.alloc(3 * 64 * 1024, " ")]);
    const writeAuthority = (/** @type {string} */ digest) =>
      fs.writeFileSync(parked, JSON.stringify({ ...authority, digest }));
    writeAuthority(createHash("sha256").update(padded).digest("hex"));
    fs.writeFileSync(authority.state, padded);
    assert.match(JSON.stringify((await history()).getBranch()), /CHILD_LITERAL_RESULT:PARK_FIRST/);
    padded[padded.length - 1] = 9;
    fs.writeFileSync(authority.state, padded);
    assert.ok(sdk.readWorkingSession !== undefined, "parked history requires native working state");
    assert.equal(sdk.readWorkingSession(authority.state).leafId, authority.leafId);
    await assert.rejects(async () => history(), /not this child's saved generation/);
    assert.equal(starts(), 1, "parked reads never wake the child");
    await gitRollout(parked, id, original);
  }

  /** A required extension fails after native open; pi update then replaces that checkout. */
  async function gitRollout(
    /** @type {string} */ parked,
    /** @type {string} */ id,
    /** @type {Buffer} */ original,
  ) {
    const { launchAt } = await import("../../../src/agent/storage.ts");
    const { parkedState } = await import("../../../src/agent/parking.ts");
    const { childServiceOptions } = await import("../../../src/agent/child-runtime.ts");
    const dir = runDir(id);
    const base = path.dirname(dir);
    const authority = readValidated(ParkedRunSchema, parked);
    const launchFile = path.join(dir, "launch.json");
    const launch = readValidated(LaunchSchema, launchFile);
    const retired = path.join(root, ".pi-git-Ab12Cd");
    const live = path.join(root, "pi-subagents");
    const entry = path.join(retired, "dist/index.js");
    const required = path.join(live, "required.js");
    fs.mkdirSync(retired);
    fs.symlinkSync(path.join(repo, "dist"), path.join(retired, "dist"), "dir");
    fs.mkdirSync(`${retired}.state`);
    fs.writeFileSync(`${retired}.state/owner`, "pi-subagents");
    fs.writeFileSync(`${retired}.state/stamp`, "");
    fs.symlinkSync(path.basename(retired), live, "dir");
    fs.writeFileSync(required, 'throw new Error("fixture checkout failed to load");');
    write(launchFile, { ...launch, entry });
    const snapshot = parseValidated(
      obj({ launch: obj({ extensions: arr(str()) }, { open: true }) }, { open: true }),
      original.toString("utf8"),
    );
    snapshot.launch.extensions = [entry, required];
    const bytes = Buffer.from(JSON.stringify(snapshot));
    fs.writeFileSync(authority.state, bytes);
    write(parked, { ...authority, digest: createHash("sha256").update(bytes).digest("hex") });
    await ensureActor(base, launchAt(base, id, launch.owner));
    const failed = readActorIdentity(dir);
    const witnessFile = path.join(dir, `wake-failure-${failed.token}.json`);
    await until(() => fs.existsSync(witnessFile), "post-open resource failure");
    const witness = readValidated(wakeFailureSchema, witnessFile);
    assert.match(witness.reason, /fixture checkout failed to load/);
    assert.deepEqual(witness.beforeOpen, {
      actorToken: failed.token,
      parkedToken: authority.token,
    });
    await waitForFailedRestore(failed.pid);

    const current = path.join(root, ".pi-git-Ef34Gh");
    fs.mkdirSync(current);
    fs.mkdirSync(`${current}.state`);
    fs.writeFileSync(`${current}.state/owner`, "pi-subagents");
    fs.writeFileSync(`${current}.state/stamp`, "");
    fs.symlinkSync(path.join(repo, "dist"), path.join(current, "dist"), "dir");
    fs.unlinkSync(live);
    fs.symlinkSync(path.basename(current), live, "dir");
    fs.writeFileSync(required, "export default function () {}");
    assert.equal(launchAt(base, id, launch.owner).entry, path.join(live, "dist/index.js"));
    // The next update prunes the old checkout and its selector metadata together.
    fs.rmSync(retired, { recursive: true });
    fs.rmSync(`${retired}.state`, { recursive: true });
    const updated = launchAt(base, id, launch.owner);
    assert.equal(updated.entry, runtimeEntry());
    const state = parkedState(dir, updated, sdk.readWorkingSession);
    assert.ok(state);
    const options = childServiceOptions(sdk, updated, state.saved);
    assert.equal(recordAt(options, "workingSession"), state.saved);
    assert.deepEqual(recordAt(state.saved, "launch")?.["extensions"], [updated.entry, required]);
    assert.deepEqual(options.resourceLoaderOptions.additionalExtensionPaths, [updated.entry]);
    assert.deepEqual(fs.readFileSync(authority.state), bytes);
  }
  async function pruneParkedFixture(/** @type {string} */ parked, /** @type {string} */ id) {
    const { state } = readValidated(ParkedAuthoritySchema, parked);
    const dir = runDir(id);
    const launch = readValidated(LaunchSchema, path.join(dir, "launch.json"));
    const runs = path.dirname(path.dirname(dir));
    await until(
      () => !fs.existsSync(path.join(dir, "actor.lock", "parking.json")),
      "the reaper retires the parking fence",
    );
    assert.ok(fs.existsSync(path.join(dir, "result.json")), "the saved run is settled");
    assert.ok(fs.existsSync(path.join(dir, "commands", `${id}.json`)));
    assert.ok(fs.existsSync(path.join(dir, "admissions", `${id}.json`)));
    const journal = fs.readFileSync(launch.sessionFile);
    fs.utimesSync(state, 1, 1);
    const stdout = childProcess.execFileSync(
      process.execPath,
      [path.join(repo, "dist/agent/prune-dead-witnesses.js"), "--apply", "--root", runs],
      { encoding: "utf8" },
    );
    assert.match(stdout, /Pruned 1 parking snapshots/);
    assert.equal(fs.existsSync(parked), false);
    assert.equal(fs.existsSync(state), false);
    assert.deepEqual(fs.readFileSync(launch.sessionFile), journal);
  }
  function publishedJournal(/** @type {string} */ sessionFile) {
    // The actor is still writing; only LF-terminated records have been published.
    return fs
      .readFileSync(sessionFile, "utf8")
      .split("\n")
      .slice(0, -1)
      .filter(Boolean)
      .map(parseJournalLine);
  }
  function intercomTexts(/** @type {string} */ sessionFile) {
    return publishedJournal(sessionFile)
      .filter((entry) => entry.type === "custom_message" && entry.customType === "intercom_message")
      .map((entry) => {
        const { content, details } = parseValidated(IntercomJournalEntrySchema, entry);
        assert.equal("bodyText" in details, false);
        assert.equal("content" in details.message, false);
        const text = readMessageText(content, details);
        assert.ok(
          text !== undefined && content.endsWith(`\n\n${text}`),
          "expected the wake message in content",
        );
        return text;
      });
  }
  async function failedWake(
    /** @type {string} */ parked,
    /** @type {string} */ childCwd,
    /** @type {string} */ runId,
  ) {
    const launch = readValidated(LaunchSchema, path.join(runDir(runId), "launch.json"));
    const names = () =>
      publishedJournal(launch.sessionFile).filter((entry) => entry.type === "session_info");
    const before = names();
    assert.ok(before.length > 0, "the named child has a recorded session name");
    const peer = nativePeerId(launch.sessionId);
    const unavailable = `${childCwd}-unavailable`;
    fs.renameSync(childCwd, unavailable);
    try {
      let previousFailureAt = 0;
      for (const id of ["first", "second"]) {
        // Each send must record its failed wake before the next explicit wake.
        const sent = await call(
          "intercom",
          { action: "send", to: peer, message: `wake-outcome-${id}` },
          `wake-outcome-${id}`,
        );
        assert.equal(sent.isError, false, JSON.stringify(sent));
        let observedFailureAt = previousFailureAt;
        await until(async () => {
          const inspection = await runsTool().execute(
            `wake-inspect-${id}`,
            { action: "inspect", id: runId },
            new AbortController().signal,
          );
          const failure = runDetails(inspection).lastWakeFailure;
          if (
            failure !== undefined &&
            typeof failure.at === "number" &&
            failure.at > previousFailureAt &&
            /saved working directory.*unavailable/i.test(failure.reason ?? "")
          ) {
            observedFailureAt = failure.at;
            return true;
          }
          return false;
        }, `wake failure recorded for ${id}`);
        previousFailureAt = observedFailureAt;
      }
      const inspection = await runsTool().execute(
        "wake-inspect",
        { action: "inspect", id: runId },
        new AbortController().signal,
      );
      assert.match(
        runDetails(inspection).lastWakeFailure?.reason ?? "",
        /saved working directory.*unavailable/i,
      );
      assert.match(contentText(inspection), /last wake failure/i);
      assert.equal(fs.existsSync(parked), true, "a failed wake retains the exact saved state");
    } finally {
      fs.renameSync(unavailable, childCwd);
    }
    fs.rmSync(path.join(root, "advance-clock"), { force: true });
    const retry = await call(
      "intercom",
      { action: "send", to: peer, message: "wake-outcome-retry" },
      "wake-outcome-retry",
    );
    assert.equal(retry.isError, false, JSON.stringify(retry));
    await until(
      () => intercomTexts(launch.sessionFile).includes("wake-outcome-retry"),
      "restored child publishes retained input",
    );
    assert.deepEqual(
      names(),
      before,
      "a parked wake restores the moved session without reinitializing its name",
    );
    assert.deepEqual(
      intercomTexts(launch.sessionFile).filter((text) => text.startsWith("wake-outcome-")),
      ["wake-outcome-first", "wake-outcome-second", "wake-outcome-retry"],
    );
  }
  async function waitForFailedRestore(/** @type {number} */ pid) {
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "the failed restore's exact process exits");
  }
  async function failedSdkWake(/** @type {string} */ parked, /** @type {string} */ runId) {
    const launch = readValidated(LaunchSchema, path.join(runDir(runId), "launch.json"));
    const saved = readValidated(ParkedRunSchema, parked);
    const peer = nativePeerId(launch.sessionId);
    fs.unlinkSync(sdkLink);
    fs.mkdirSync(sdkLink);
    fs.writeFileSync(
      path.join(sdkLink, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
    );
    try {
      const sent = await call(
        "intercom",
        { action: "send", to: peer, message: "wake-sdk-original" },
        "wake-sdk-send",
      );
      assert.equal(sent.isError, false, JSON.stringify(sent));
      await until(async () => {
        const inspection = await runsTool().execute(
          "wake-sdk-wait",
          { action: "inspect", id: runId },
          new AbortController().signal,
        );
        return /selected-sdk/.test(runDetails(inspection).lastWakeFailure?.reason ?? "");
      }, "SDK wake failure recorded");
      const inspection = await runsTool().execute(
        "wake-sdk-inspect",
        { action: "inspect", id: runId },
        new AbortController().signal,
      );
      assert.match(runDetails(inspection).lastWakeFailure?.reason ?? "", /selected-sdk/);
      assert.equal(fs.existsSync(parked), true);

      const processFile = path.join(runDir(runId), "actor.lock/process.json");
      const failed = readValidated(ActorIdentitySchema, processFile);
      await waitForFailedRestore(failed.pid);
      const witnessFile = path.join(runDir(runId), `wake-failure-${failed.token}.json`);
      const witness = readValidated(wakeFailureSchema, witnessFile);
      assert.deepEqual(witness.beforeOpen, { actorToken: failed.token, parkedToken: saved.token });
      const originalState = fs.readFileSync(saved.state);
      const base = path.dirname(runDir(runId));
      fs.unlinkSync(witnessFile);
      await assert.rejects(ensureActor(base, launch), /another actor generation/);
      for (const beforeOpen of [
        { actorToken: "another-actor", parkedToken: saved.token },
        { actorToken: failed.token, parkedToken: "another-parked-generation" },
      ]) {
        fs.writeFileSync(witnessFile, JSON.stringify({ ...witness, beforeOpen }));
        await assert.rejects(ensureActor(base, launch), /another actor generation/);
        assert.deepEqual(
          readValidated(ActorIdentitySchema, processFile),
          failed,
          "ambiguous claim remains untouched",
        );
        assert.deepEqual(fs.readFileSync(saved.state), originalState);
      }
      write(witnessFile, { ...witness, beforeOpen: undefined });
      await assert.rejects(ensureActor(base, launch), /another actor generation/);
      write(witnessFile, witness);
      try {
        // A matching token is not enough while its current process may still be alive.
        const live = { ...ownIdentity(), token: failed.token };
        fs.writeFileSync(processFile, JSON.stringify(live));
        await ensureActor(base, launch);
        assert.equal(fs.readFileSync(processFile, "utf8"), JSON.stringify(live));
        assert.deepEqual(fs.readFileSync(saved.state), originalState);
      } finally {
        fs.writeFileSync(processFile, JSON.stringify(failed));
      }
    } finally {
      fs.rmSync(sdkLink, { recursive: true });
      fs.symlinkSync(sdkRoot, sdkLink, "dir");
    }
    fs.rmSync(path.join(root, "advance-clock"), { force: true });
    const retry = await call(
      "intercom",
      { action: "send", to: peer, message: "wake-sdk-retry" },
      "wake-sdk-retry",
    );
    assert.equal(retry.isError, false, JSON.stringify(retry));
    await until(
      () => intercomTexts(launch.sessionFile).includes("wake-sdk-retry"),
      "restored child publishes retained input",
    );
    assert.deepEqual(
      intercomTexts(launch.sessionFile).filter((text) => text.startsWith("wake-sdk-")),
      ["wake-sdk-original", "wake-sdk-retry"],
    );
  }
  return { parkedAuthority, failedWake, failedSdkWake };
}
