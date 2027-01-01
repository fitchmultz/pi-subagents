import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  darwinBirthAtPublication,
  isChildProcessReplaced,
  isShellBirth,
  observeProcessExits,
  readChildProcessIdentity,
  readChildProcessStatus,
  readProcessClock,
  trySignalChildTree,
} from "../shared/post-exit-stdio-guard.ts";
import { isPreviousAndroidBoot } from "../shared/linux-process.ts";
import { agentObservationSocketPath } from "../pi-intercom/broker/paths.ts";
import { hasErrorCode } from "../shared/unknown.ts";
import {
  admissionSchema,
  processSchema,
  resultSchema,
  type Launch,
  type Parked,
  type ProcessIdentity,
} from "./contracts.ts";
import {
  conversation,
  enqueue,
  exclusivePublication,
  latest,
  latestSaved,
  missing,
  read,
  readCommandMetadata,
  runDirectory,
  safeId,
  write,
  writeDurableRecord,
} from "./storage.ts";
import {
  localActorAlive,
  releaseClaim,
  removeObservedLock,
  signalLocalActor,
  spawnActor,
  type LaunchClaim,
} from "./actor-spawn.ts";
import {
  exitReceipt,
  generation,
  handoffToken,
  inspectPark,
  parkedAuthority,
  parkedFile,
  parkedPath,
  parkingMarker,
  workingPath,
} from "./generation.ts";
import { notifyInventory } from "./inventory-events.ts";
import { OwnershipLock, serializeLocalOwnership } from "./ownership-lock.ts";
import { sameDirectory } from "./cwd.ts";
import { pendingActorReset, runCommandFenced } from "./run-state.ts";

/** Darwin's in-memory publication bound; Android records carry their own native clock. */
interface Published {
  readonly published: number | undefined;
}
export type OwnedProcess = ProcessIdentity & Published;
type ClaimedProcess = Pick<ProcessIdentity, "pid" | "identity" | "clock"> & Published;
export type ActorIdentity = OwnedProcess & { readonly directory: string };

/** Owner records follow their process's birth; stat after read only moves the bound later. */
export function published<T extends object>(file: string, record: T): T & Published;
export function published<T extends object>(
  file: string,
  record: T | undefined,
): (T & Published) | undefined;
export function published<T extends object>(
  file: string,
  record: T | undefined,
): (T & Published) | undefined {
  return record && { ...record, published: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs };
}
/** Settles liveness without a birth lookup; undefined means compare the recorded birth. */
function probe(identity: Pick<ProcessIdentity, "pid" | "identity" | "clock">): boolean | undefined {
  if (isPreviousAndroidBoot(identity.clock?.boot)) {
    return false;
  }
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    // EPERM still names a live PID, possibly another user's reuse; check its birth below.
    if (!hasErrorCode(error, "EPERM")) {
      return !hasErrorCode(error, "ESRCH");
    }
  }
  return identity.identity === "unverified" ? true : undefined;
}
function hasExitProof(identity: OwnedProcess | ActorIdentity): boolean {
  return (
    ("directory" in identity && exitReceipt(identity.directory, identity) !== undefined) ||
    isPreviousAndroidBoot(identity.clock?.boot)
  );
}
/** Local tracking or a durable exit can answer without a process-table lookup. */
export function localActorPresence(identity: ClaimedProcess | ActorIdentity): boolean | undefined {
  if (!("directory" in identity)) {
    return undefined;
  }
  const local = localActorAlive(identity);
  if (local !== undefined) {
    return local;
  }
  return hasExitProof(identity) ? false : undefined;
}
function presence(identity: ClaimedProcess | ActorIdentity): "live" | "exited" | "uncertain" {
  const local = localActorPresence(identity);
  if (local !== undefined) {
    return local ? "live" : "exited";
  }
  const probed = probe(identity);
  if (probed === false) {
    return "exited";
  }
  // Signal 0 succeeds for zombies, so existing PIDs still need a status lookup.
  const status = readChildProcessStatus(identity.pid);
  if (status?.zombie === true) {
    return "exited";
  }
  if (probed === true) {
    return "uncertain";
  }
  if (status?.identity === identity.identity) {
    return "live";
  }
  if (replaced(identity)) {
    return "exited";
  }
  return status === undefined && probe(identity) === false ? "exited" : "uncertain";
}
export function alive(identity: ClaimedProcess | ActorIdentity): boolean {
  // Uncertain identity remains possibly owned; only death/replacement authorizes reuse.
  return presence(identity) !== "exited";
}
/** Routine `alive` without waiting on `ps`; signals still use the synchronous proof. */
export async function observeAlive(
  identities: readonly (ClaimedProcess | ActorIdentity)[],
): Promise<boolean[]> {
  const pending: { index: number; claim: ClaimedProcess }[] = [];
  const verdicts = identities.map((claim, index) => {
    const local = localActorPresence(claim);
    if (local !== undefined) {
      return local;
    }
    const live = probe(claim);
    if (live === false) {
      return false;
    }
    pending.push({ index, claim });
    return live ?? true;
  });
  const exits = await observeProcessExits(pending.map(({ claim }) => claim));
  pending.forEach(({ index }, i) => {
    verdicts[index] = exits[i] !== true;
  });
  return verdicts;
}
function replaced(identity: ClaimedProcess): boolean {
  return (
    identity.identity !== "unverified" &&
    isChildProcessReplaced(identity.pid, identity.identity, identity.published, identity.clock)
  );
}
export function ownIdentity(pid = process.pid): Omit<ProcessIdentity, "token"> {
  // An ordinary main or managed launcher need not be a group leader. Ambiguous live PIDs fail closed.
  const clock = readProcessClock();
  return {
    pid,
    identity: readChildProcessIdentity(pid) ?? "unverified",
    ...(clock !== undefined ? { clock } : {}),
  };
}
export function actor(base: string, launch: Launch): ActorIdentity | undefined {
  const directory = conversation(base, launch);
  const file = path.join(directory, "actor.lock", "process.json");
  const identity = published(file, read(file, processSchema));
  return identity && { ...identity, directory };
}

/** Inactive conversations don't need their saved launch hydrated during owner shutdown. */
export function hasShutdownWork(directory: string): boolean {
  const file = path.join(directory, "actor.lock", "process.json");
  if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    return false;
  }
  const identity = read(file, processSchema);
  // Keep ambiguous claims on the normal stop path so it can report invalid records.
  if (identity === undefined) {
    return true;
  }
  if (!exitReceipt(directory, identity) && probe(identity) !== false) {
    return true;
  }
  // The actor's exit does not prove that its detached native shells exited.
  return shellEntries(directory, identity.token).some(alive);
}

type ActorClaim =
  | { readonly kind: "absent" | "launcher-only"; readonly process: undefined }
  | { readonly kind: "actor-live" | "actor-exited"; readonly process: OwnedProcess }
  | { readonly kind: "uncertain"; readonly process: OwnedProcess | undefined };

export function possiblyLive(claim: ActorClaim | undefined): boolean {
  return (
    claim?.kind === "actor-live" || (claim?.kind === "uncertain" && claim.process !== undefined)
  );
}

/** Launcher claims do not prove actor identity; shell ownership is checked separately. */
export function inspectActorClaim(base: string, launch: Launch): ActorClaim {
  const process = actor(base, launch);
  if (process !== undefined) {
    switch (presence(process)) {
      case "live":
        return { kind: "actor-live", process };
      case "exited":
        return { kind: "actor-exited", process };
      case "uncertain":
        return { kind: "uncertain", process };
    }
  }
  const lock = path.join(conversation(base, launch), "actor.lock");
  if (!fs.existsSync(lock)) {
    return { kind: "absent", process: undefined };
  }
  return {
    kind:
      read(path.join(lock, "claim.json"), processSchema) === undefined
        ? "uncertain"
        : "launcher-only",
    process: undefined,
  };
}
async function awaitStopping(
  dir: string,
  existing: ActorIdentity | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (existing) {
    const stopping = path.join(dir, `stopping-${safeId(existing.token)}.json`);
    const deadline = Date.now() + (fs.existsSync(stopping) ? 5000 : 30_000);
    // A stopping or preparing generation keeps its claim until it exits or drops its marker.
    for (;;) {
      const evidence = generation(dir, existing);
      if (
        (!evidence.stopping && !evidence.parking) ||
        (await observeAlive([existing]))[0] === false
      ) {
        break;
      }
      signal?.throwIfAborted();
      if (Date.now() > deadline) {
        throw new Error("Previous actor is still stopping; no replacement was launched.");
      }
      // The old actor must actually exit before replacing its generation.
      await delay(25);
    }
  }
}
async function launchClaimedActor(
  base: string,
  launch: Launch,
  lock: string,
  signal?: AbortSignal,
): Promise<void> {
  let identity: fs.Stats | undefined;
  let token: string | undefined;
  let state: "claimed" | "spawned" | "released" = "claimed";
  const claim: LaunchClaim = {
    reaped: (closed) => {
      pruneAfterExit(conversation(base, launch), closed);
      try {
        pruneParkingSnapshots(base, launch, { apply: true });
      } catch {
        // Reaping cannot fail because of housekeeping; the maintenance CLI can retry.
      }
    },
    spawned: () => {
      state = "spawned";
    },
    release: () => {
      if (state === "claimed") {
        state = "released";
        releaseClaim(lock, identity, token);
      }
    },
    releaseDead: () => {
      if (state !== "released") {
        state = "released";
        releaseClaim(lock, identity, token, true);
      }
    },
  };
  try {
    identity = fs.lstatSync(lock);
    token = randomUUID();
    await writeDurableRecord(path.join(lock, "claim.json"), { ...ownIdentity(), token });
    signal?.throwIfAborted();
    await spawnActor(base, launch, token, claim);
  } catch (error) {
    claim.release();
    throw error;
  }
}
function shouldReplaceActor(
  existing: OwnedProcess,
  launch: Launch,
  replaceLiveActor: boolean,
): boolean {
  return (
    replaceLiveActor || (existing.cwd !== undefined && !sameDirectory(existing.cwd, launch.cwd))
  );
}

export async function ensureActor(
  base: string,
  launch: Launch,
  signal?: AbortSignal,
  options?: Omit<StartActorOptions, "signal">,
): Promise<void> {
  await startActor(base, launch, false, {
    signal,
    replaceLiveActor: options?.replaceLiveActor === true,
    publishInitialRun: options?.publishInitialRun,
  });
}

interface StartActorOptions {
  readonly signal?: AbortSignal | undefined;
  readonly replaceLiveActor?: boolean | undefined;
  readonly publishInitialRun?: (() => Promise<void>) | undefined;
}

async function ensureActorOnce(
  base: string,
  launch: Launch,
  requireParked: boolean,
  options: StartActorOptions,
): Promise<"done" | "retry-replace"> {
  const { signal, replaceLiveActor = false } = options;
  signal?.throwIfAborted();
  const dir = conversation(base, launch);
  const current = actor(base, launch);
  if (
    !requireParked &&
    current !== undefined &&
    shouldReplaceActor(current, launch, replaceLiveActor) &&
    possiblyLive(inspectActorClaim(base, launch))
  ) {
    requestStop(base, launch);
  }
  await awaitStopping(dir, actor(base, launch), signal);
  signal?.throwIfAborted();
  const ownership = new OwnershipLock(dir);
  try {
    // The command is visible before its directory flush completes. Keep cold
    // retries from claiming this conversation until its first command is durable.
    if (options.publishInitialRun !== undefined) {
      await options.publishInitialRun();
      signal?.throwIfAborted();
    }
    if (requireParked) {
      const target = latestSaved(base, launch);
      parkFailure(base, target);
      if (!parkedFile(dir) || pendingActorReset(base, target)) {
        throw new Error("No parked working state for this configuration; the child was not woken.");
      }
      return await ensureClaimedActor(base, target, false, signal);
    }
    return await ensureClaimedActor(base, launch, replaceLiveActor, signal);
  } finally {
    ownership.close();
  }
}

async function startActor(
  base: string,
  launch: Launch,
  requireParked: boolean,
  options: StartActorOptions = {},
): Promise<void> {
  const dir = conversation(base, launch);
  await serializeLocalOwnership(
    dir,
    async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if ((await ensureActorOnce(base, launch, requireParked, options)) === "done") {
          return;
        }
        // Interleaved wake spawned a stale-cwd actor before OwnershipLock; stop and retry.
      }
      throw new Error(
        "Previous actor in another working directory remained live; no replacement was launched.",
      );
    },
    options.signal,
  );
  notifyInventory(base, launch.id);
}

async function ensureClaimedActor(
  base: string,
  launch: Launch,
  replaceLiveActor: boolean,
  signal?: AbortSignal,
): Promise<"done" | "retry-replace"> {
  const dir = conversation(base, launch);
  const lock = path.join(dir, "actor.lock");
  // Reinspect only after acquiring the cross-process ownership lock.
  const observed = fs.lstatSync(lock, { throwIfNoEntry: false });
  const claim = inspectActorClaim(base, launch);
  const existing = claim.process;
  if (possiblyLive(claim)) {
    return existing !== undefined && shouldReplaceActor(existing, launch, replaceLiveActor)
      ? "retry-replace"
      : "done";
  }
  parkFailure(base, launch, existing);
  if (existing) {
    pruneAfterExit(dir, existing.token);
    if (shells(base, launch, existing.token).some(alive)) {
      throw new Error("Owned native shell work remains live; stop it before continuing.");
    }
    removeObservationEndpoint(existing.token);
    removeObservedLock(lock, observed);
  }
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error("Actor launch is ambiguous; retained claim prevents duplicate launch.", {
        cause: error,
      });
    }
    throw error;
  }
  await launchClaimedActor(base, launch, lock, signal);
  return "done";
}
export function parkFailure(base: string, launch: Launch, exited?: OwnedProcess): void {
  const { evidence, parkedToken, restoring } = inspectPark(
    conversation(base, launch),
    actor(base, launch),
  );
  if (!restoring) {
    return;
  }
  const live = alive(restoring);
  if (live && !exited) {
    return;
  }
  if (handoffToken(evidence, live, (exited ?? restoring).token) !== parkedToken) {
    throw new Error(
      "Parked working state belongs to another actor generation; nothing was reopened.",
    );
  }
}
/** A broker wake may only restore exact parked state, never reopen the journal alone. */
export async function wakeActor(base: string, launch: Launch, signal?: AbortSignal): Promise<void> {
  await startActor(base, launch, true, { signal });
}
/** A crashed generation cannot unlink its endpoint; its exact token names the leftover. */
function removeObservationEndpoint(token: string): void {
  try {
    const socketPath = agentObservationSocketPath(token);
    if (fs.lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket() === true) {
      fs.rmSync(socketPath, { force: true });
    }
  } catch {
    // Observation leftovers are inert to a new token and must never block native work.
  }
}
function verifyLiveness(identity: OwnedProcess): boolean {
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    // Another user's live PID is released only by the same proof as a signalable one.
    if (hasErrorCode(error, "ESRCH") || (hasErrorCode(error, "EPERM") && replaced(identity))) {
      return false;
    }
    throw new Error("Actor liveness is ambiguous; no stop was sent.", { cause: error });
  }
  return true;
}
function verifyDarwinBirth(identity: OwnedProcess, actual: string | undefined): boolean {
  // Repeated local times during DST fallback can make a recycled PID appear to match.
  const proof = darwinBirthAtPublication(identity.pid, identity.published);
  if (proof === "after" || (proof === "unknown" && !verifyLiveness(identity))) {
    return false;
  }
  if (proof === "before" && actual === identity.identity) {
    return true;
  }
  throw new Error("Cannot verify actor process identity; no signal sent.");
}
export function verifyProcess(identity: OwnedProcess | ActorIdentity): boolean {
  if (hasExitProof(identity)) {
    return false;
  }
  // On macOS, skip spawning ps for reaped actors and shell entries during stop preflight.
  if (process.platform === "darwin" && probe(identity) === false) {
    return false;
  }
  const status = readChildProcessStatus(identity.pid);
  if (status?.zombie === true || !verifyLiveness(identity)) {
    return false;
  }
  if (identity.identity === "unverified") {
    throw new Error("Cannot verify actor process identity; no signal sent.");
  }
  const actual = status?.identity;
  if (process.platform === "darwin") {
    return verifyDarwinBirth(identity, actual);
  }
  if (actual !== identity.identity) {
    if (actual === undefined && !verifyLiveness(identity)) {
      // Native abort can reap a shell between the liveness probe and birth lookup.
      return false;
    }
    // A different-birth process at the PID proves the recorded process is gone.
    if (replaced(identity)) {
      return false;
    }
    throw new Error("Cannot verify actor process identity; no signal sent.");
  }
  return true;
}
export function signalProcess(
  identity: OwnedProcess | ActorIdentity,
  signal: NodeJS.Signals,
): boolean {
  if (process.platform === "win32" && "directory" in identity) {
    const signaled = signalLocalActor(identity, signal);
    if (signaled !== undefined) {
      return signaled;
    }
    if (identity.identity === "unverified") {
      return false;
    }
  }
  if (!verifyProcess(identity)) {
    return false;
  }
  return trySignalChildTree(
    { pid: identity.pid, kill: (s) => process.kill(identity.pid, s) },
    signal,
  );
}
function stopDisposition(
  identity: ActorIdentity,
  verify: () => boolean,
): "local" | "signalable" | "cooperative" | "exited" {
  if (hasExitProof(identity)) {
    return "exited";
  }
  const local = process.platform === "win32" ? localActorAlive(identity) : undefined;
  if (local !== undefined) {
    return local ? "local" : "exited";
  }
  if (identity.identity === "unverified") {
    // A live PID is not proof of ownership, but the actor checks the stop command's token.
    return probe(identity) === false ? "exited" : "cooperative";
  }
  return verify() ? "signalable" : "exited";
}

export function requestStop(
  base: string,
  launch: Launch,
  onError?: (error: unknown) => void,
): {
  targets: (OwnedProcess | ActorIdentity)[];
  cooperativeActor: ActorIdentity | undefined;
  command: string | undefined;
} {
  const attempt = (operation: () => boolean, preflight = true): boolean => {
    try {
      return operation();
    } catch (error) {
      if (preflight && onError === undefined) {
        throw error;
      }
      onError?.(error);
      return false;
    }
  };
  const identity = actor(base, launch);
  if (!identity) {
    return { targets: [], cooperativeActor: undefined, command: undefined };
  }
  // Keep the native shell ledger preflight; an ambiguous shell is not a signal target.
  const shellsToSignal = shells(base, launch, identity.token).filter((target) =>
    attempt(() => verifyProcess(target)),
  );
  const disposition = stopDisposition(identity, () => attempt(() => verifyProcess(identity)));
  const command =
    disposition === "exited"
      ? undefined
      : enqueue(base, launch, { action: "stop", actorToken: identity.token });
  if (command !== undefined || shellsToSignal.length > 0) {
    write(path.join(conversation(base, launch), `stopping-${safeId(identity.token)}.json`), {
      at: Date.now(),
    });
  }
  const live: (OwnedProcess | ActorIdentity)[] = [...shellsToSignal];
  if (disposition === "local" || disposition === "signalable") {
    live.unshift(identity);
  }
  live.forEach((target) => {
    // A local Windows child gets time to cooperate before forceful escalation.
    if (target !== identity || disposition !== "local") {
      // A birth can become unreadable after publication. Skip the signal, not
      // the already committed stop or its caller's notification and timer.
      attempt(() => signalProcess(target, "SIGTERM"), false);
    }
  });
  return {
    targets: live,
    cooperativeActor: disposition === "cooperative" ? identity : undefined,
    command,
  };
}
export function shell(file: string, token: string): OwnedProcess | undefined {
  const identity = published(file, read(file, processSchema));
  if (identity && identity.token !== token) {
    throw new Error("Foreign or missing native shell identity.");
  }
  return identity;
}
/** Read the whole ledger before callers change ownership or send signals. */
export function shells(
  base: string,
  launch: Launch,
  token: string,
): (OwnedProcess & { readonly file: string })[] {
  return [...shellEntries(conversation(base, launch), token)];
}
export function liveShellFile(base: string, launch: Launch, token: string): string | undefined {
  return shellEntries(conversation(base, launch), token).find(alive)?.file;
}
function* shellEntries(
  directory: string,
  token: string,
): Generator<OwnedProcess & { readonly file: string }> {
  const dir = path.join(directory, "shells", safeId(token));
  for (const { name } of directoryEntries(dir)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const file = path.join(dir, name);
    const identity = shell(file, token);
    if (!identity) {
      // A closed generation can be reclaimed after enumeration. A dangling
      // publication is different: its missing contents are still ambiguous.
      if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        throw new Error("Foreign or missing native shell identity.");
      }
      continue;
    }
    yield { ...identity, file };
  }
}
function directoryEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error;
  }
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function ownedDirectory(dir: string): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  return (
    stat?.isDirectory() === true && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0
  );
}

function deadPublication(file: string, token: string): readonly string[] {
  try {
    const files = exclusivePublication(file);
    if (files) {
      const identity = shell(file, token);
      if (identity && isShellBirth(identity.pid, identity.identity) && !alive(identity)) {
        return files;
      }
    }
  } catch {
    // Malformed, foreign or unreadable records must remain untouched.
  }
  return [];
}

function removeEmptyGeneration(ledger: string): void {
  try {
    fs.rmdirSync(ledger);
  } catch (error) {
    if (!missing(error) && !hasErrorCode(error, "ENOTEMPTY")) {
      throw error;
    }
  }
}

/** Caller has fenced this exact, never-reused actor token. No signal is sent here. */
function pruneGeneration(dir: string, token: string, apply: boolean): number {
  if (!UUID.test(token)) {
    return 0;
  }
  const root = path.join(dir, "shells");
  const ledger = path.join(root, token);
  if (!ownedDirectory(root) || !ownedDirectory(ledger)) {
    return 0;
  }
  let count = 0;
  for (const { name } of directoryEntries(ledger)) {
    if (!name.endsWith(".json") || !UUID.test(name.slice(0, -5))) {
      continue;
    }
    const files = deadPublication(path.join(ledger, name), token);
    if (files.length > 0) {
      if (apply) {
        files.forEach((item) => {
          fs.rmSync(item, { force: true });
        });
      }
      count++;
    }
  }
  if (apply) {
    removeEmptyGeneration(ledger);
  }
  return count;
}

function pruneAfterExit(dir: string, token: string): void {
  try {
    pruneGeneration(dir, token, true);
  } catch {
    // Best-effort housekeeping cannot interrupt actor cleanup or ownership handoff.
  }
}

/** Snapshot directories *before* checking ownership. Future launches always get a fresh token. */
export function pruneClosedShells(base: string, launch: Launch, apply: boolean): number {
  const dir = conversation(base, launch);
  const root = path.join(dir, "shells");
  if (!ownedDirectory(root)) {
    return 0;
  }
  const candidates = directoryEntries(root).filter((entry) => entry.isDirectory());
  const lock = path.join(dir, "actor.lock");
  if (fs.lstatSync(lock, { throwIfNoEntry: false }) && !ownedDirectory(lock)) {
    return 0;
  }
  const claim = inspectActorClaim(base, launch);
  if (claim.kind === "uncertain" || claim.kind === "launcher-only") {
    return 0;
  }
  let count = 0;
  for (const { name } of candidates) {
    if (claim.kind !== "actor-live" || name !== claim.process.token) {
      count += pruneGeneration(dir, name, apply);
    }
  }
  return count;
}

const PARKED_TTL_MS = 24 * 60 * 60_000;
const LEGACY_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function workingFiles(dir: string): string[] {
  return directoryEntries(dir)
    .filter((entry) => entry.isFile() && /^working-[\w-]{1,128}\.json$/.test(entry.name))
    .map(({ name }) => path.join(dir, name));
}

function pruneOrphans(
  dir: string,
  files: readonly string[],
  apply: boolean,
  ...tokens: readonly (string | undefined)[]
): number {
  const kept = new Set(
    tokens.flatMap((token) => (token === undefined ? [] : [workingPath(dir, token)])),
  );
  let count = 0;
  for (const file of files) {
    if (!kept.has(file)) {
      if (apply) {
        fs.rmSync(file, { force: true });
      }
      count++;
    }
  }
  return count;
}

/** The owning actor calls this after adopting or publishing parking state. */
export function pruneParkingOrphans(dir: string): void {
  const files = workingFiles(dir);
  if (files.length > 0 && !fs.lstatSync(parkingMarker(dir), { throwIfNoEntry: false })) {
    pruneOrphans(dir, files, true, parkedAuthority(dir)?.token);
  }
}

function parkingFenceClosed(dir: string, claim: ActorClaim, apply: boolean): boolean {
  const marker = parkingMarker(dir);
  const preparing = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!preparing) {
    return true;
  }
  // Successful parking leaves this fence in place until the actor has actually exited.
  // A stale marker is also retired once the actor is exited even without matching authority.
  if (!preparing.isFile() || claim.kind !== "actor-exited") {
    return false;
  }
  if (apply) {
    fs.rmSync(marker, { force: true });
  }
  return true;
}

function hasPendingCommands(dir: string): boolean {
  const commands = path.join(dir, "commands");
  return directoryEntries(commands).some(({ name }) => {
    if (!name.endsWith(".json")) {
      return false;
    }
    const command = readCommandMetadata(path.join(commands, name));
    if (!command) {
      return false;
    }
    if (command.action === "run" && runCommandFenced(path.dirname(dir), command.runId)) {
      return false;
    }
    const admission = read(
      path.join(dir, "admissions", `${safeId(command.id)}.json`),
      admissionSchema,
    );
    return admission?.id !== command.id || admission.action !== command.action;
  });
}

function expiredParkingFile(
  base: string,
  launch: Launch,
  parked: Parked,
  ttlMs: number,
): string | undefined {
  const dir = conversation(base, launch);
  const file = workingPath(fs.realpathSync(dir), parked.token);
  const snapshot = fs.lstatSync(file, { throwIfNoEntry: false });
  if (
    parked.sessionId !== launch.sessionId ||
    file !== parked.state ||
    snapshot?.isFile() !== true ||
    (Date.now() - snapshot.mtimeMs < ttlMs && snapshot.size <= LEGACY_SNAPSHOT_BYTES)
  ) {
    return undefined;
  }
  const latestDir = runDirectory(base, latest(base, launch).id);
  let settled: boolean;
  try {
    settled = read(path.join(latestDir, "result.json"), resultSchema) !== undefined;
  } catch {
    return undefined;
  }
  return settled && !hasPendingCommands(dir) ? file : undefined;
}

function pruneObservedParking(
  base: string,
  launch: Launch,
  files: readonly string[],
  { apply, ttlMs }: { readonly apply: boolean; readonly ttlMs: number },
): number {
  const dir = conversation(base, launch);
  const claim = inspectActorClaim(base, launch);
  if (claim.kind === "uncertain" || claim.kind === "launcher-only") {
    return 0;
  }
  const parked = parkedAuthority(dir);
  const parkedToken = parked?.token;
  if (!parkingFenceClosed(dir, claim, apply)) {
    return 0;
  }
  const liveToken = claim.kind === "actor-live" ? claim.process.token : undefined;
  const expired =
    parked && liveToken === undefined ? expiredParkingFile(base, launch, parked, ttlMs) : undefined;
  if (expired !== undefined && apply) {
    // First withdraw the authority so new readers fall back to the journal.
    fs.rmSync(parkedPath(dir), { force: true });
    fs.rmSync(expired, { force: true });
  }
  return Number(expired !== undefined) + pruneOrphans(dir, files, apply, parkedToken, liveToken);
}

/** Reclaim only disposable parking files; journal-only continuation remains available. */
export function pruneParkingSnapshots(
  base: string,
  launch: Launch,
  { apply, ttlMs = PARKED_TTL_MS }: { readonly apply: boolean; readonly ttlMs?: number },
): number {
  const dir = conversation(base, launch);
  // Enumerate before checking the marker: a later cut cannot be among these files.
  const files = workingFiles(dir);
  const ownership = apply ? new OwnershipLock(dir) : undefined;
  try {
    const lock = fs.lstatSync(path.dirname(parkingMarker(dir)), { throwIfNoEntry: false });
    if (lock && !lock.isDirectory()) {
      return 0;
    }
    return pruneObservedParking(base, launch, files, { apply, ttlMs });
  } finally {
    ownership?.close();
  }
}
