import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJsonProjection } from "../shared/journal-frames.ts";
import { stableManagedGitPath } from "../shared/runtime-module-path.ts";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { RUNNER_IDLE_PARK_MS, type Launch, type Parked } from "./contracts.ts";
import { errorText, loadSDK, runtimeEntry, type WorkerSDK, type WorkingState } from "./host.ts";
import {
  conversation,
  latestSaved,
  missing,
  read,
  runDirectories,
  runDirectory,
  savedEntries,
  savedLaunch,
  withRuntime,
  write,
  writeLiveSnapshot,
} from "./storage.ts";
import {
  actor as claimedActor,
  alive,
  liveShellFile,
  observeAlive,
  pruneParkingOrphans,
  shell,
  wakeActor,
  type ActorIdentity,
} from "./process.ts";
import { pendingActorReset } from "./run-state.ts";
import {
  generation,
  handoffToken,
  inspectPark,
  parkedAuthority,
  parkedFile,
  parkedPath,
  parkingMarker,
  wakeFailureReason,
  workingPath,
} from "./generation.ts";
import { DirectoryWatch, Wake } from "./wake.ts";
import { PARK, type ParkRequest, type WakeResult } from "../shared/parking.ts";
import { nativePeerId } from "../pi-intercom/session-targets.ts";
import type { NativeHistory } from "../pi-intercom/last-message.ts";

type Restore = NonNullable<WorkerSDK["readWorkingSession"]>;
export type Runtime = Awaited<ReturnType<WorkerSDK["createAgentSessionRuntime"]>>;
export type ParkOutcome = "resident" | "exit-parked" | "exit-failed";
type SessionManager = Parameters<WorkerSDK["createAgentSessionRuntime"]>[1]["sessionManager"];
type OpenSource =
  | { readonly kind: "journal"; readonly obsoleteParked?: Parked | undefined }
  | { readonly kind: "parked"; readonly state: string; readonly saved: WorkingState };
type RestorePhase =
  | { readonly kind: "unopened" }
  | { readonly kind: "opening" | "adopted"; readonly source: OpenSource };
interface WorkingHold {
  readonly state: WorkingState;
  readonly sleepReady: boolean;
  readonly blockers: readonly string[];
  readonly assertHeld: () => void;
  readonly release: () => Promise<void>;
}
/** Fork-only native cut and strict final exit; official Pi children stay resident. */
type Parkable = AgentSession & {
  readonly acquireWorkingSession: (options: {
    boundary: "settled";
    entries: "journal";
    signal?: AbortSignal;
  }) => Promise<WorkingHold>;
};
/** The runner's view of its own work; parking never admits or runs commands itself. */
interface Resident {
  readonly pi: ExtensionAPI;
  readonly busy: boolean;
  /**
   * False once queued commands, work, stopping or a viewer appeared. Never admits: a prompt
   * started under the native hold fails, so the runner admits only after release.
   */
  readonly quiet: () => boolean;
  readonly errors: string[];
  /** Aborts preparation once the owner stops or dies. */
  readonly signal: AbortSignal;
}
interface Finalizing {
  readonly setFinalization: (
    finalization: (session: AgentSession) => Promise<void>,
    options: { strictShutdown: boolean },
  ) => void;
}
function parkable(session: AgentSession): session is Parkable {
  return typeof Reflect.get(session, "acquireWorkingSession") === "function";
}
function finalizing(runtime: Runtime): runtime is Runtime & Finalizing {
  return typeof Reflect.get(runtime, "setFinalization") === "function";
}
function fence(pi: ExtensionAPI, park: boolean): Promise<boolean> {
  let fenced = Promise.resolve(false);
  pi.events.emit(PARK, {
    park,
    reply: (parked) => {
      fenced = parked;
    },
  } satisfies ParkRequest);
  return fenced;
}
async function cut(
  pi: ExtensionAPI,
  session: Parkable,
  { quiet, errors, signal }: Omit<Resident, "pi" | "busy">,
): Promise<WorkingHold | undefined> {
  try {
    // Save handlers may legitimately append entries; only the pre-cut leaf proves idleness.
    if ((await fence(pi, true)) && quiet() && session.isIdle) {
      return await session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
        signal,
      });
    }
  } catch (error) {
    errors.push(errorText(error));
  }
  return undefined;
}
const PARK_AFTER_MS = RUNNER_IDLE_PARK_MS;
/** Ephemeral owner hint outside the watched owner directory; absent hints use the timer. */
const lastIdleSchema = obj({ token: str() }, { open: true });
function lastIdleFile(agentDir: string, base: string): string {
  let canonical = path.resolve(base);
  try {
    canonical = fs.realpathSync(base);
  } catch {
    // A not-yet-created base still names its own future marker location.
  }
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return path.join(agentDir, "sessions", ".agent-idle", `${key}.json`);
}
/** SHA-256 of every state byte through one reused chunk, like the native state reader. */
function digest(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let count = fs.readSync(fd, chunk); count > 0; count = fs.readSync(fd, chunk)) {
      hash.update(chunk.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** Parked authority names this session and exactly the saved generation's state bytes. */
function exact(
  restore: Restore,
  parked: Parked,
  state: string,
  launch: Pick<Launch, "sessionId" | "sessionFile">,
): WorkingState | undefined {
  if (
    parked.sessionId !== launch.sessionId ||
    parked.state !== state ||
    digest(state) !== parked.digest
  ) {
    return undefined;
  }
  const saved = restore(state);
  if (
    saved.sessionFile !== launch.sessionFile ||
    saved.header.id !== launch.sessionId ||
    saved.leafId !== parked.leafId
  ) {
    return undefined;
  }
  normalizeResources(saved, path.dirname(state), launch);
  return saved;
}

/** Both SDK preparation and restore consume this copy. Keep the hashed bytes untouched. */
function normalizeResources(
  saved: WorkingState,
  dir: string,
  launch: Pick<Launch, "sessionId" | "sessionFile">,
): void {
  const resources: unknown = Reflect.get(saved, "launch");
  if (!isRecord(resources)) {
    return;
  }
  const entry = runtimeEntry();
  for (const key of ["extensions", "skills", "prompts", "themes"]) {
    const paths = resources[key];
    if (!isUnknownArray(paths) || !paths.every((item) => typeof item === "string")) {
      continue;
    }
    const legacy =
      key === "extensions" && paths.some((item) => item !== entry)
        ? savedEntries(dir, launch)
        : undefined;
    resources[key] = paths.map((item) =>
      legacy?.has(item) === true ? entry : stableManagedGitPath(item),
    );
  }
}

/** This child's exact parked generation, if any; mismatched authority restores nothing. */
export function parkedState(
  dir: string,
  launch: Pick<Launch, "sessionId" | "sessionFile">,
  restore: Restore | undefined,
): { readonly state: string; readonly saved: WorkingState } | undefined {
  const parked = parkedAuthority(dir);
  if (!parked) {
    return undefined;
  }
  if (!restore) {
    throw new Error("Parked working state needs the Pi fork that saved it; nothing was reopened.");
  }
  // Native working state requires a canonical parent, not a symlinked alias like macOS /var.
  const state = workingPath(fs.realpathSync(dir), parked.token);
  let saved: WorkingState | undefined;
  try {
    saved = exact(restore, parked, state, launch);
  } catch (error) {
    // History readers can hold a pointer observed just before maintenance or adoption removed it.
    if (missing(error) && !parkedFile(dir)) {
      return undefined;
    }
    throw error;
  }
  if (!saved) {
    throw new Error(
      "Parked working state is not this child's saved generation; nothing was reopened.",
    );
  }
  return { state, saved };
}

/** One actor generation's idle parking and exact restore; commands stay with the runner. */
export class Parking {
  private restore: RestorePhase = { kind: "unopened" };
  private since: number | undefined;
  private leaf?: string | null;
  private messageCount: number | undefined;
  private messageTail: AgentSession["messages"][number] | undefined;
  private shell?: string | undefined;
  private finalIdle = false;
  private marked = false;
  private yielded = false;
  private readonly base: string;
  private readonly launch: Launch;
  private readonly token: string;
  private readonly sdk: WorkerSDK;
  private readonly lastIdle: string;
  constructor(base: string, launch: Launch, token: string, sdk: WorkerSDK) {
    this.base = base;
    this.launch = launch;
    this.token = token;
    this.sdk = sdk;
    this.lastIdle = lastIdleFile(launch.agentDir, base);
  }
  private get dir(): string {
    return runDirectory(this.base, this.launch.rootId);
  }
  private get file(): string {
    return parkedPath(this.dir);
  }
  get saved(): WorkingState | undefined {
    return this.restore.kind !== "unopened" && this.restore.source.kind === "parked"
      ? this.restore.source.saved
      : undefined;
  }
  /** Working-state open is in memory until adoption. Journal open can migrate headers. */
  get preservesParkedCut(): boolean {
    return (
      this.restore.kind === "unopened" ||
      (this.restore.kind === "opening" && this.restore.source.kind === "parked")
    );
  }
  open(): SessionManager {
    const { sdk, launch } = this;
    const { openWorkingSession: restore } = sdk;
    const changed = pendingActorReset(this.base, launch);
    const parked = changed
      ? undefined
      : parkedState(this.dir, launch, restore && sdk.readWorkingSession);
    this.restore = {
      kind: "opening",
      source: parked
        ? { kind: "parked", ...parked }
        : { kind: "journal", ...(changed ? { obsoleteParked: parkedAuthority(this.dir) } : {}) },
    };
    if (!parked || !restore) {
      return sdk.SessionManager.open(
        launch.sessionFile,
        path.dirname(launch.sessionFile),
        launch.cwd,
      );
    }
    return restore(parked.saved);
  }
  /** The ready restored generation owns this state now; a later park writes a new cut. */
  adopt(): void {
    if (this.restore.kind !== "opening") {
      return;
    }
    const { source } = this.restore;
    if (source.kind === "parked") {
      fs.rmSync(this.file);
    } else if (source.obsoleteParked !== undefined) {
      fs.rmSync(this.file, { force: true });
    }
    this.restore = { kind: "adopted", source };
    this.pruneOrphans();
  }
  private pruneOrphans(): void {
    try {
      pruneParkingOrphans(this.dir);
    } catch {
      // Leftovers are safe to retry in maintenance; housekeeping cannot fail native startup/exit.
    }
  }
  /** Both exit outcomes have disposed the runtime; only one publishes parked authority. */
  async park(runtime: Runtime, actor: Resident): Promise<ParkOutcome> {
    if (!this.eligible(runtime.session, actor.busy)) {
      return "resident";
    }
    const hold = await this.prepare(runtime, actor);
    return hold ? this.commit(runtime, hold, actor.errors) : "resident";
  }
  private hasShell(): boolean {
    const witness = this.shell === undefined ? undefined : shell(this.shell, this.token);
    if (!witness || !alive(witness)) {
      this.shell = liveShellFile(this.base, this.launch, this.token);
    }
    return this.shell !== undefined;
  }
  /** Final idle: no run, turn, journal change, viewer or owned shell for the full period. */
  eligible(session: AgentSession, busy: boolean): boolean {
    const now = performance.now();
    const leaf = session.sessionManager.getLeafId();
    if (leaf !== this.leaf) {
      const messagesChanged = this.observeLeaf(session, leaf);
      this.since = undefined;
      if (messagesChanged) {
        this.finalIdle = false;
        this.marked = false;
        this.yielded = false;
      }
    }
    if (busy || !session.isIdle) {
      this.since = undefined;
      this.finalIdle = false;
      this.marked = false;
      this.yielded = false;
      return false;
    }
    const hadShell = this.shell !== undefined;
    if (this.since !== undefined && !hadShell && now - this.since < PARK_AFTER_MS) {
      if (!this.displaced(session)) {
        return false;
      }
      // A shell may have appeared after the initial shell-free idle check.
      if (this.hasShell()) {
        this.since = now;
        this.finalIdle = false;
        this.marked = false;
        this.yielded = false;
        return false;
      }
      return true;
    }
    const shellPresent = this.hasShell();
    if (shellPresent || hadShell || this.since === undefined) {
      this.since = now;
      if (shellPresent) {
        this.finalIdle = false;
        this.marked = false;
        this.yielded = false;
      } else if (!this.finalIdle) {
        this.finalIdle = true;
        this.yielded = false;
        this.marked = this.publishLastIdle(session);
      }
      return false;
    }
    return true;
  }
  /**
   * Observe a new leaf with the live message tail. A pure journal entry keeps the same
   * messages, so only genuine message activity invalidates a final-idle claim.
   */
  private observeLeaf(session: AgentSession, leaf: string | null): boolean {
    const messages = session.messages;
    const tail = messages.at(-1);
    const changed =
      this.messageCount !== undefined &&
      (this.messageCount !== messages.length || this.messageTail !== tail);
    this.leaf = leaf;
    this.messageCount = messages.length;
    this.messageTail = tail;
    return changed;
  }
  /** A sibling finishing later becomes the one warm child; this idle actor parks normally. */
  private displaced(session: AgentSession): boolean {
    if (!this.marked || this.yielded || !this.sdk.writeWorkingSession || !parkable(session)) {
      return false;
    }
    try {
      const last = read(this.lastIdle, lastIdleSchema);
      return last !== undefined && last.token !== this.token;
    } catch {
      return false;
    }
  }
  private publishLastIdle(session: AgentSession): boolean {
    if (!this.sdk.writeWorkingSession || !parkable(session)) {
      return false;
    }
    try {
      writeLiveSnapshot(this.lastIdle, { token: this.token });
      return true;
    } catch {
      return false;
    }
  }
  /**
   * Fence broker input, then hold a settled sleep-ready cut of the same quiet idle leaf. Any
   * raced command releases and unfences before resuming. An escaping failure retains
   * the launcher marker while the actor shuts down, but still releases and unfences.
   */
  private async prepare(
    runtime: Runtime,
    { pi, quiet, errors, signal }: Resident,
  ): Promise<WorkingHold | undefined> {
    const { session } = runtime;
    this.since = performance.now();
    this.yielded = true;
    if (!parkable(session) || !this.sdk.writeWorkingSession || !finalizing(runtime)) {
      return undefined;
    }
    // A launcher that enqueues after this marker waits for exit, then wakes the saved state.
    const marker = parkingMarker(this.dir);
    write(marker, { at: Date.now() });
    let hold: WorkingHold | undefined;
    let outcome: "failed" | "resident" | "committed" = "failed";
    try {
      hold = await cut(pi, session, {
        quiet: () => quiet() && session.sessionManager.getLeafId() === this.leaf,
        errors,
        signal,
      });
      // Revalidate after the awaited fence and save, immediately before the irreversible commit.
      if (hold?.sleepReady === true && quiet()) {
        outcome = "committed";
        return hold;
      }
      outcome = "resident";
      return undefined;
    } finally {
      if (outcome !== "committed") {
        await rollbackParking(outcome === "resident" ? marker : undefined, hold, pi, errors);
        // Save participants may have appended entries; only message activity is a new idle claim.
        const leaf = session.sessionManager.getLeafId();
        if (leaf !== this.leaf && this.observeLeaf(session, leaf)) {
          this.since = undefined;
          this.finalIdle = false;
          this.marked = false;
          this.yielded = false;
        }
      }
    }
  }
  /** Commit: native strict exit, then capture; failure leaves no parked authority. */
  private async commit(
    runtime: Runtime,
    hold: WorkingHold,
    errors: string[],
  ): Promise<Exclude<ParkOutcome, "resident">> {
    const save = this.sdk.writeWorkingSession;
    if (save && finalizing(runtime)) {
      runtime.setFinalization((final) => this.capture(final, save), { strictShutdown: true });
    }
    // No await between release and dispose: native final exit fences new turns in this tick.
    const released = hold.release();
    const disposed = runtime.dispose();
    const settled = await Promise.allSettled([released, disposed]);
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        errors.push(errorText(outcome.reason));
      }
    }
    let parked: string | undefined;
    try {
      parked = parkedAuthority(this.dir)?.token;
    } catch (error) {
      errors.push(errorText(error));
    }
    if (parked !== this.token) {
      // Truthful boundary: retained input stays queued and nothing restarts implicitly.
      try {
        write(path.join(this.dir, "park-failed.json"), { token: this.token, errors });
      } catch (error) {
        errors.push(errorText(error));
      }
      return "exit-failed";
    }
    return "exit-parked";
  }
  private async capture(
    session: AgentSession,
    save: (file: string, state: WorkingState) => void,
  ): Promise<void> {
    if (!parkable(session)) {
      throw new Error("Native working state is unavailable.");
    }
    const hold = await session.acquireWorkingSession({ boundary: "settled", entries: "journal" });
    try {
      if (!hold.sleepReady) {
        throw new Error(`Final working state is not sleep-ready: ${hold.blockers.join("; ")}`);
      }
      const state = workingPath(fs.realpathSync(this.dir), this.token);
      save(state, hold.state);
      hold.assertHeld();
      write(this.file, {
        token: this.token,
        cwd: this.launch.cwd,
        provider: this.launch.provider,
        model: this.launch.model,
        state,
        digest: digest(state),
        sessionId: this.launch.sessionId,
        leafId: hold.state.leafId,
      });
    } finally {
      await hold.release();
    }
  }
}
/** Release uncommitted preparation; only a resident actor may clear its launcher marker. */
async function rollbackParking(
  marker: string | undefined,
  hold: WorkingHold | undefined,
  pi: ExtensionAPI,
  errors: string[],
): Promise<void> {
  try {
    await hold?.release();
  } catch (error) {
    errors.push(errorText(error));
  }
  try {
    await fence(pi, false);
  } catch (error) {
    errors.push(errorText(error));
  }
  try {
    if (marker !== undefined) {
      fs.rmSync(marker, { force: true });
    }
  } catch (error) {
    errors.push(errorText(error));
  }
}
export interface OwnedRuns {
  readonly base: string;
  readonly owner: string;
}

const PEER_LAUNCH_FIELDS = new Set(["id", "owner", "sessionId"]);

function matchesPeer(runs: OwnedRuns, id: string, peer: string): boolean {
  try {
    const fields = readJsonProjection(
      path.join(runDirectory(runs.base, id), "launch.json"),
      (keys) => keys.length === 0 || (keys.length === 1 && PEER_LAUNCH_FIELDS.has(String(keys[0]))),
    );
    return (
      fields["id"] === id &&
      fields["owner"] === runs.owner &&
      typeof fields["sessionId"] === "string" &&
      nativePeerId(fields["sessionId"]) === peer
    );
  } catch {
    return false;
  }
}

/** The broker names a parked child by native peer ID; only this owner's conversations match. */
function ownedRun(runs: OwnedRuns | undefined, peer: unknown): Launch | undefined {
  if (!runs || typeof peer !== "string") {
    return undefined;
  }
  for (const id of runDirectories(runs.base)) {
    if (matchesPeer(runs, id, peer)) {
      return latestSaved(runs.base, savedLaunch(runs.base, id, runs.owner));
    }
  }
  return undefined;
}

/** The captured leaf's root-to-leaf path, as a live session manager reports it. */
function branchOf(state: WorkingState): ReturnType<NativeHistory["getBranch"]> {
  const entries = new Map(state.entries.map((entry) => [entry.id, entry]));
  const branch = [];
  for (
    let entry = entries.get(state.leafId ?? "");
    entry !== undefined;
    entry = entries.get(entry.parentId ?? "")
  ) {
    branch.push(entry);
  }
  return branch.reverse();
}
async function history(
  runs: OwnedRuns | undefined,
  peer: string,
): Promise<NativeHistory | undefined> {
  const launch = ownedRun(runs, peer);
  if (!launch || !runs) {
    return undefined;
  }
  const dir = conversation(runs.base, launch);
  if (!parkedFile(dir)) {
    return undefined;
  }
  const restore = (await loadSDK(launch.sdk)).readWorkingSession;
  const state = parkedState(dir, launch, restore)?.saved;
  return state && { getBranch: () => branchOf(state) };
}

function unavailableCwd(cwd: string): string | undefined {
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      return `Saved working directory ${cwd} is unavailable: not a directory.`;
    }
    fs.accessSync(cwd, fs.constants.X_OK);
  } catch (error) {
    return `Saved working directory ${cwd} is unavailable: ${errorText(error)}.`;
  }
  return undefined;
}

/** Watch before probing so readiness, adoption or exit during the probe can't be lost. */
async function* watchWake(
  identity: ActorIdentity,
  signal: AbortSignal,
  interruptSleep = signal,
): AsyncGenerator<boolean> {
  const wake = new Wake();
  const watch = new DirectoryWatch(identity.directory, () => true, wake.raise);
  const abort = addAbortListener(interruptSleep, wake.raise);
  try {
    for (;;) {
      signal.throwIfAborted();
      wake.take();
      watch.ensure();
      const [live] = await observeAlive([identity]);
      signal.throwIfAborted();
      yield live !== false;
      // DirectoryWatch reconciles dropped hints without imposing a deadline on native startup.
      await wake.sleep(200);
    }
  } finally {
    abort[Symbol.dispose]();
    watch.close();
  }
}

/** A continuation needs an adopted cut or proof that a failed wake can hand it forward. */
export async function awaitParkRestore(
  base: string,
  launch: Launch,
  signal: AbortSignal,
  waitBudget: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const dir = conversation(base, launch);
  const inspect = () => inspectPark(dir, claimedActor(base, launch));
  let state = inspect();
  while (state.restoring) {
    const { restoring, parkedToken: originalToken } = state;
    const interruptSleep = AbortSignal.any([signal, waitBudget]);
    for await (const live of watchWake(restoring, signal, interruptSleep)) {
      signal.throwIfAborted();
      state = inspect();
      if (
        state.restoring?.token !== restoring.token ||
        state.restoring.pid !== restoring.pid ||
        state.parkedToken !== originalToken
      ) {
        break;
      }
      if (!live || state.evidence.exit !== undefined) {
        // The ownership lock is not held; re-reading could mix two wake generations.
        if (handoffToken(state.evidence, false, restoring.token) !== originalToken) {
          throw new Error(
            "Parked working state belongs to another actor generation; nothing was reopened.",
          );
        }
        return originalToken;
      }
      // Preflight may outlast the budget. Only a still-live owner of this cut needs more time.
      if (waitBudget.aborted) {
        throw new Error(
          "The child is still restoring its parked state. No continuation was launched.",
          {
            cause: waitBudget.reason,
          },
        );
      }
    }
  }
  return state.parkedToken;
}

/** A spawned actor is only requested until its own readiness or exit is observed. */
async function awaitWake(
  base: string,
  launch: Launch,
  signal: AbortSignal,
  legacy: boolean,
): Promise<void> {
  const identity = claimedActor(base, launch);
  if (!identity) {
    throw new Error("The wake returned without an observable actor claim.");
  }
  const directory = identity.directory;
  for await (const actorAlive of watchWake(identity, signal)) {
    const evidence = generation(directory, identity);
    if (legacy && evidence.ready && !evidence.parkedFile) {
      return;
    }
    const failure = wakeFailureReason(evidence, { legacy, actorAlive, directory });
    if (failure !== undefined) {
      throw new Error(failure);
    }
  }
}

function wakeFailed(
  current: OwnedRuns | undefined,
  launch: Launch | undefined,
  error: unknown,
): WakeResult {
  let reason = errorText(error);
  const unavailable = launch && unavailableCwd(launch.cwd);
  if (unavailable !== undefined) {
    reason += ` ${unavailable}`;
  }
  if (current && launch) {
    try {
      write(path.join(conversation(current.base, launch), "wake-failure.json"), {
        at: Date.now(),
        reason,
      });
    } catch (recordError) {
      reason += ` Wake failure could not be recorded: ${errorText(recordError)}.`;
    }
  }
  return { status: "failed", reason };
}

type PendingWake =
  | { readonly kind: "cancelled" }
  | { readonly kind: "settled"; readonly result: WakeResult };

/** Serialized wake and captured-history reader for an owner's parked children. */
export class ParkedChildren {
  private readonly pending = new Map<string, Promise<PendingWake>>();
  private readonly runs: () => OwnedRuns | undefined;
  private readonly signal: AbortSignal;

  constructor(runs: () => OwnedRuns | undefined, signal: AbortSignal) {
    this.runs = runs;
    this.signal = signal;
  }

  private async attempt(peer: string, registered?: AbortSignal): Promise<PendingWake> {
    const registeredAborted = (): boolean => registered?.aborted === true;
    if (registeredAborted()) {
      return { kind: "cancelled" };
    }
    let current: OwnedRuns | undefined;
    let launch: Launch | undefined;
    const cancelled = registered ? AbortSignal.any([this.signal, registered]) : this.signal;
    try {
      current = this.runs();
      launch = ownedRun(current, peer);
      if (!current || !launch) {
        throw new Error("No active agent runtime owns this parked child.");
      }
      await wakeActor(current.base, withRuntime(launch), cancelled);
      await awaitWake(current.base, launch, cancelled, registered === undefined);
      return { kind: "settled", result: { status: "requested" } };
    } catch (error) {
      if (registeredAborted() && !this.signal.aborted) {
        return { kind: "cancelled" };
      }
      if (this.signal.aborted) {
        return { kind: "settled", result: { status: "requested" } };
      }
      return { kind: "settled", result: wakeFailed(current, launch, error) };
    }
  }

  wake(peer: string, registered?: AbortSignal): Promise<WakeResult> {
    if (registered?.aborted === true) {
      return Promise.resolve({ status: "requested" });
    }
    const previous = this.pending.get(peer);
    const startWake = (): Promise<PendingWake> =>
      registered?.aborted === true
        ? Promise.resolve({ kind: "cancelled" })
        : this.attempt(peer, registered);
    const entry = previous
      ? previous.then((outcome) =>
          outcome.kind === "settled" && outcome.result.status === "requested"
            ? outcome
            : startWake(),
        )
      : startWake();
    this.pending.set(peer, entry);
    const clear = () => {
      if (this.pending.get(peer) === entry) {
        this.pending.delete(peer);
      }
    };
    void entry.then(clear, clear);
    return entry.then((outcome) =>
      outcome.kind === "settled" ? outcome.result : { status: "requested" },
    );
  }

  history(peer: string): Promise<NativeHistory | undefined> {
    return history(this.runs(), peer);
  }
}
