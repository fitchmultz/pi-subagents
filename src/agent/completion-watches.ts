import * as path from "node:path";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "../shared/unknown.ts";
import { actorKey } from "./actor-spawn.ts";
import { stalledMarker } from "./activity.ts";
import type { WaveBudget } from "./completion-budget.ts";
import type { Launch } from "./contracts.ts";
import type { InactiveRuns } from "./notification-inventory.ts";
import { notifications } from "./notifications.ts";
import { stamp, type ActorObservation, type PendingRun } from "./notification-scan-cache.ts";
import { observeAlive, type ActorIdentity } from "./process.ts";
import { runDirectories, runDirectory } from "./storage.ts";
import { DirectoryWatch, pathStamp, type WatchState } from "./wake.ts";

/** The observer follows active run metadata, not every entry below the owner directory. */
export function observerInputs(
  base: string,
  active: readonly Launch[],
): ReadonlyMap<string, ReadonlySet<string>> {
  return new Map(
    active.map(({ id }) => {
      const run = runDirectory(base, id);
      return [id, new Set([path.join(run, "telemetry.json"), path.join(run, "waiting.json")])];
    }),
  );
}

type RunPaths = ReadonlyMap<string, ReadonlySet<string>>;
type DirectoryInputs = Map<string, Set<string>>;

function indexFile(directories: Map<string, DirectoryInputs>, file: string, runId?: string): void {
  const directory = path.dirname(file);
  const inputs = directories.get(directory) ?? new Map<string, Set<string>>();
  const ids = inputs.get(file) ?? new Set<string>();
  if (runId !== undefined) {
    ids.add(runId);
  }
  inputs.set(file, ids);
  directories.set(directory, inputs);
}

/** Watches the files and remote process births that can change completion inventory. */
export class CompletionWatches {
  private readonly watches = new Map<string, DirectoryWatch>();
  private readonly unwatched = new Set<string>();
  private directories = new Map<string, DirectoryInputs>();
  private observed = new Map<string, string>();
  private observerFiles = new Set<string>();
  private readonly dirtyObserverRunIds = new Set<string>();
  private readonly observerMembershipIds = new Set<string>();
  private baseDir = "";
  private baseStamp: string | undefined;
  private ids: ReadonlySet<string> = new Set();
  private revalidateAll = true;
  private ownerMembershipHint = false;
  private readonly membershipHints = new Set<string>();
  private dirtyRunIds = new Set<string>();
  private pending: ReadonlyMap<string, PendingRun> = new Map();
  private inactive: InactiveRuns = new Map();
  private remoteActors: readonly ActorIdentity[] = [];
  private readonly remoteRuns = new Map<string, Set<string>>();
  private checking: readonly ActorIdentity[] | undefined;
  private observedActors = new Map<string, ActorObservation>();
  private readonly reporter: BackgroundReporter;
  private readonly wake: () => void;
  private readonly stallChanged: ((runId: string) => void) | undefined;
  constructor(
    reporter: BackgroundReporter,
    wake: () => void,
    stallChanged?: (runId: string) => void,
  ) {
    this.reporter = reporter;
    this.wake = wake;
    this.stallChanged = stallChanged;
  }

  enroll(runId: string): void {
    this.membershipHints.add(runId);
  }

  invalidate(runId?: string): void {
    if (runId === undefined) {
      this.revalidateAll = true;
    } else {
      this.dirtyRunIds.add(runId);
      // A local launch signal can precede or outlive the owner directory hint.
      if (!this.ids.has(runId)) {
        this.enroll(runId);
      }
      if (this.inactive.has(runId)) {
        this.observerMembershipIds.add(runId);
      }
      // A local actor-exit event names its conversation root, not necessarily
      // the attempt that was admitted when it exited.
      this.invalidateDirectory(path.join(this.baseDir, runId));
    }
  }

  /** A saved result can precede its wake hint at Pi's steering cut. */
  checkResultPublications(): boolean {
    for (const id of this.pending.keys()) {
      if (this.dirtyRunIds.has(id)) {
        continue;
      }
      const result = path.join(runDirectory(this.baseDir, id), "result.json");
      const observed = this.observed.get(result);
      if (observed !== undefined && pathStamp(result) !== observed) {
        this.dirtyRunIds.add(id);
      }
    }
    return (
      this.dirtyRunIds.size > 0 ||
      this.membershipHints.size > 0 ||
      this.ownerMembershipHint ||
      this.revalidateAll
    );
  }

  scan(
    source: Parameters<typeof notifications>[0],
    base: string,
    owner: string,
    budget?: WaveBudget,
    deferNotices = false,
    verifyPending = true,
  ): ReturnType<typeof notifications> & {
    readonly invalidated: ReadonlySet<string> | undefined;
    readonly observerRunIds: ReadonlySet<string> | undefined;
    readonly observerMembershipIds: ReadonlySet<string>;
  } {
    this.baseDir = base;
    const currentBaseStamp = stamp(base);
    const invalidated = this.prepareScan(currentBaseStamp, verifyPending);
    this.captureObserved(invalidated);
    const observerRunIds = invalidated?.union(this.dirtyObserverRunIds);
    const result = notifications(source, base, owner, {
      observedActors: this.observedActors,
      waveBudget: budget,
      dirtyRunIds: invalidated,
      ids: this.ids,
      pending: this.pending,
      inactive: this.inactive,
      deferNotices,
    });
    this.acceptScan(result, currentBaseStamp);
    const observerMembershipIds = new Set(this.observerMembershipIds);
    this.observerMembershipIds.clear();
    this.dirtyObserverRunIds.clear();
    return Object.assign(result, { invalidated, observerRunIds, observerMembershipIds });
  }

  private prepareScan(currentBaseStamp: string | undefined, verifyPending: boolean) {
    this.reconcileMembership(currentBaseStamp);
    this.checkUncertainInputs();
    if (verifyPending && !this.revalidateAll) {
      this.addDirty(this.pending.keys());
      this.checkInactiveRuns();
    }
    return this.revalidateAll ? undefined : this.dirtyRunIds;
  }

  private reconcileMembership(currentBaseStamp: string | undefined): void {
    const baseChanged = currentBaseStamp !== this.baseStamp;
    // A replacement can leave an idle owner watching the old inode with no
    // recovery probe. The stamp detects it without checking sibling watches.
    if (
      (baseChanged || this.ownerMembershipHint) &&
      this.watches.has(this.baseDir) &&
      !this.unwatched.has(this.baseDir) &&
      this.ensure(this.baseDir) === "armed"
    ) {
      this.revalidateAll = true;
    }
    if (
      baseChanged ||
      this.ownerMembershipHint ||
      this.membershipHints.size > 0 ||
      this.revalidateAll ||
      this.unwatched.has(this.baseDir)
    ) {
      const changed = this.refreshMembership();
      if (baseChanged && !this.revalidateAll) {
        // A listing reports names, not their identities. An unexplained
        // mutation can include a replacement at an unchanged name.
        this.revalidateAll =
          !changed.isSubsetOf(this.membershipHints) ||
          (changed.size === 0 && this.membershipHints.isDisjointFrom(this.ids));
      }
    }
  }

  private checkUncertainInputs(): void {
    const directories = this.ownerMembershipHint
      ? this.unwatched.union(new Set([this.baseDir]))
      : this.unwatched;
    for (const directory of directories) {
      const inputs = this.directories.get(directory);
      if (inputs !== undefined) {
        this.checkInputs(inputs);
      }
    }
  }

  private refreshMembership(): ReadonlySet<string> {
    const ids = new Set(runDirectories(this.baseDir));
    const changed = ids.symmetricDifference(this.ids);
    this.addDirty(changed);
    for (const id of changed) {
      this.observerMembershipIds.add(id);
    }
    this.ids = ids;
    return changed;
  }

  private captureObserved(invalidated: ReadonlySet<string> | undefined): void {
    // A recovery stamp must precede the canonical read. A publication during
    // reconciliation must still differ at the next probe, even if no hint arrives.
    for (const inputs of this.directories.values()) {
      for (const [file, ids] of inputs) {
        if (
          ids.size === 0 ||
          invalidated === undefined ||
          !ids.isDisjointFrom(invalidated) ||
          !ids.isDisjointFrom(this.dirtyObserverRunIds)
        ) {
          const current = pathStamp(file);
          if (current !== this.observed.get(file)) {
            // A shared file can change for another attempt whose own hint was
            // lost. Don't advance its recovery stamp without checking that run.
            this.invalidateFile(file, ids);
            this.observed.set(file, current);
          }
        }
      }
    }
  }

  private acceptScan(
    result: ReturnType<typeof notifications>,
    currentBaseStamp: string | undefined,
  ): void {
    this.pending = result.pending;
    this.inactive = result.inactive;
    this.baseStamp = currentBaseStamp;
    this.revalidateAll = false;
    this.ownerMembershipHint = false;
    this.membershipHints.clear();
    this.dirtyRunIds = new Set(result.outcome.kind === "partial" ? result.outcome.retryRunIds : []);
    if (result.outcome.kind === "complete") {
      // A missing result still needs its proof on the next scan. A real result,
      // successor, or removed claim no longer does.
      this.observedActors = result.retainedActors;
    }
    this.remoteActors = result.remoteActors;
    this.remoteRuns.clear();
    for (const [id, { remoteActor }] of this.pending) {
      if (remoteActor !== undefined) {
        const key = actorKey(remoteActor);
        const ids = this.remoteRuns.get(key) ?? new Set<string>();
        ids.add(id);
        this.remoteRuns.set(key, ids);
      }
    }
    if (this.hasPendingRemoteActors(new Set())) {
      this.checkRemoteActors();
    }
  }

  private hasPendingRemoteActors(checkedKeys: ReadonlySet<string>): boolean {
    return this.remoteActors.some((claim) => {
      const key = actorKey(claim);
      return !checkedKeys.has(key) && !this.observedActors.has(key);
    });
  }

  /** A restarted owner has no child handle to publish an exit receipt. Compare births
   * off the scan path; only this attachment and the exact actor generation may use it. */
  checkRemoteActors(): void {
    const actors = this.remoteActors;
    if (actors.length === 0 || this.checking) {
      return;
    }
    this.checking = actors;
    const checkedKeys = new Set(actors.map((claim) => actorKey(claim)));
    void observeAlive(actors).then(
      (live) => {
        if (this.checking !== actors) {
          return;
        }
        this.checking = undefined;
        let changed = false;
        for (const [index, claim] of actors.entries()) {
          const key = actorKey(claim);
          const ids = this.remoteRuns.get(key);
          const alive = live[index];
          if (
            ids &&
            ((alive === false && typeof this.observedActors.get(key) !== "number") ||
              (alive === true && !this.observedActors.has(key)))
          ) {
            this.observedActors.set(key, alive ? "live" : Date.now());
            this.addDirty(ids);
            changed = true;
          }
        }
        if (changed) {
          this.wake();
        }
        if (this.hasPendingRemoteActors(checkedKeys)) {
          this.checkRemoteActors();
        }
      },
      () => {
        if (this.checking === actors) {
          this.checking = undefined;
          // The recovery probe retries; a failed birth lookup is not a change.
          if (this.hasPendingRemoteActors(checkedKeys)) {
            this.checkRemoteActors();
          }
        }
      },
    );
  }

  private addDirty(ids: Iterable<string>): void {
    for (const id of ids) {
      this.dirtyRunIds.add(id);
    }
  }

  private invalidateDirectory(directory: string): void {
    if (directory === this.baseDir) {
      this.revalidateAll = true;
      return;
    }
    const inputs = this.directories.get(directory);
    if (inputs !== undefined) {
      for (const ids of inputs.values()) {
        this.addDirty(ids);
      }
    }
  }

  update(
    base: string,
    paths: RunPaths,
    observerPaths?: RunPaths,
    extraFiles: readonly string[] = [],
  ): "poll" | "rescan" | "hints" {
    this.baseDir = base;
    const previous = this.directories;
    this.indexInputs(base, paths, observerPaths, extraFiles);
    for (const [directory, watch] of this.watches) {
      if (!this.directories.has(directory)) {
        watch.close();
        this.watches.delete(directory);
        this.unwatched.delete(directory);
        this.reporter.recover(`watch:${directory}`);
      }
    }
    let rescan = false;
    for (const [directory, inputs] of this.directories) {
      rescan = this.refreshWatch(directory, inputs, previous.get(directory)) || rescan;
    }
    if (this.unwatched.size > 0) {
      return "poll";
    }
    return rescan ? "rescan" : "hints";
  }

  private refreshWatch(
    directory: string,
    inputs: DirectoryInputs,
    previous: DirectoryInputs | undefined,
  ): boolean {
    const retarget =
      directory !== this.baseDir &&
      (previous === undefined ||
        previous.size !== inputs.size ||
        inputs.keys().some((file) => !previous.has(file)));
    if (!retarget && this.watches.has(directory) && !this.unwatched.has(directory)) {
      return false;
    }
    const targets = retarget ? new Set(inputs.keys()) : undefined;
    if (this.ensure(directory, targets) === "armed") {
      this.invalidateDirectory(directory);
      return true;
    }
    if (!retarget) {
      return false;
    }
    // Rebinding can swallow a hint queued by the old watch. Reconcile added
    // inputs and changed retained inputs, never the ones that were dropped.
    let changed = false;
    for (const [file, ids] of inputs) {
      if (previous?.has(file) !== true || pathStamp(file) !== this.observed.get(file)) {
        this.invalidateFile(file, ids);
        changed = true;
      }
    }
    return changed;
  }

  private indexInputs(
    base: string,
    paths: RunPaths,
    observerPaths: RunPaths | undefined,
    extraFiles: readonly string[],
  ): void {
    const directories = new Map<string, DirectoryInputs>([[base, new Map()]]);
    const observed = new Map<string, string>();
    const observerFiles = new Set<string>();
    for (const inputs of observerPaths === undefined ? [paths] : [paths, observerPaths]) {
      for (const [id, files] of inputs) {
        for (const file of files) {
          indexFile(directories, file, id);
          if (inputs === observerPaths && !observed.has(file)) {
            observerFiles.add(file);
          }
          observed.set(file, this.observed.get(file) ?? "");
        }
      }
    }
    for (const file of extraFiles) {
      indexFile(directories, file);
      observed.set(file, this.observed.get(file) ?? "");
    }
    if (this.stallChanged !== undefined) {
      for (const [id, { active }] of this.pending) {
        if (active !== undefined) {
          const file = path.join(runDirectory(base, id), stalledMarker);
          indexFile(directories, file, id);
          observed.set(file, this.observed.get(file) ?? "");
        }
      }
    }
    this.directories = directories;
    this.observed = observed;
    this.observerFiles = observerFiles;
  }

  /** Watches are hints. The existing recovery cadence checks identities and file
   * stamps, including in-place updates that never touch a directory stamp. */
  recover(): boolean {
    this.checkRemoteActors();
    let extraChanged = false;
    const baseChanged = this.recoverMembership();
    for (const directory of this.watches.keys()) {
      const state = this.ensure(directory);
      if (state === "armed") {
        this.invalidateDirectory(directory);
      }
    }
    for (const files of this.directories.values()) {
      extraChanged = this.checkInputs(files) || extraChanged;
    }
    this.checkInactiveRuns();
    for (const [id, { probePid }] of this.pending) {
      if (probePid) {
        this.dirtyRunIds.add(id);
      }
    }
    return (
      baseChanged ||
      extraChanged ||
      this.revalidateAll ||
      this.dirtyRunIds.size > 0 ||
      this.dirtyObserverRunIds.size > 0
    );
  }

  private recoverMembership(): boolean {
    if (pathStamp(this.baseDir) !== (this.baseStamp ?? "")) {
      // Let the next scan reconcile the changed stamp and membership together.
      return true;
    }
    // A polled owner may gain a directory without a distinguishable timestamp.
    try {
      const changed = this.refreshMembership();
      this.revalidateAll ||= !changed.isSubsetOf(this.membershipHints);
      return changed.size > 0;
    } catch {
      // Reconciliation owns the diagnostic and retry if the listing is still unreadable.
      this.revalidateAll = true;
      return true;
    }
  }

  private checkInputs(files: DirectoryInputs): boolean {
    let extraChanged = false;
    for (const [file, ids] of files) {
      if (pathStamp(file) !== this.observed.get(file)) {
        this.invalidateFile(file, ids);
        extraChanged ||= ids.size === 0;
      }
    }
    return extraChanged;
  }

  private checkInactiveRuns(): void {
    for (const [id, inactive] of this.inactive) {
      const dir = path.join(this.baseDir, id);
      const publication = inactive === "empty" ? "launch.json" : "result.json";
      if (pathStamp(path.join(dir, publication)) !== "") {
        this.dirtyRunIds.add(id);
      } else if (inactive === "superseded") {
        const successor = pathStamp(path.join(dir, "successor.json"));
        if (successor === "" || successor === "unreadable") {
          this.dirtyRunIds.add(id);
        }
      }
    }
  }

  private hint(directory: string, file: string | null): boolean {
    if (
      file === null ||
      file === "" ||
      path.dirname(file) !== "." ||
      file === path.basename(directory)
    ) {
      return this.directoryHint(directory);
    }
    if (directory === this.baseDir) {
      this.memberHint(file);
      this.fileHint(directory, file);
      return true;
    }
    return this.fileHint(directory, file);
  }

  private memberHint(id: string): void {
    // Named membership hints are also needed on coarse-timestamp filesystems.
    this.membershipHints.add(id);
    if (this.ids.has(id)) {
      this.dirtyRunIds.add(id);
      this.observerMembershipIds.add(id);
    }
  }

  private directoryHint(directory: string): boolean {
    if (directory === this.baseDir) {
      // A coalesced owner hint can arrive after a local publication's scan.
      // Reconcile membership against that scan's stamp, not the entire history.
      this.ownerMembershipHint = true;
      return true;
    }
    this.invalidateDirectory(directory);
    // A coarse run-directory event may be its replacement, not just an indexed
    // input changing. Track the named entry even when it no longer has inputs.
    if (path.dirname(directory) === this.baseDir) {
      const id = path.basename(directory);
      this.dirtyRunIds.add(id);
      this.observerMembershipIds.add(id);
    }
    return true;
  }

  private fileHint(directory: string, file: string): boolean {
    const changed = path.join(directory, file);
    const ids = this.directories.get(directory)?.get(changed);
    if (ids === undefined) {
      return false;
    }
    if (
      this.stallChanged !== undefined &&
      file === stalledMarker &&
      path.dirname(directory) === this.baseDir
    ) {
      this.observed.set(changed, pathStamp(changed));
      this.stallChanged(path.basename(directory));
      return false;
    }
    this.invalidateFile(changed, ids);
    return true;
  }

  private invalidateFile(file: string, ids: ReadonlySet<string>): void {
    if (this.observerFiles.has(file)) {
      for (const id of ids) {
        this.dirtyObserverRunIds.add(id);
      }
      return;
    }
    this.addDirty(ids);
    if (
      path.basename(file) === "launch.json" &&
      path.dirname(path.dirname(file)) === this.baseDir
    ) {
      this.observerMembershipIds.add(path.basename(path.dirname(file)));
    }
  }

  private ensure(directory: string, targets?: ReadonlySet<string>): WatchState {
    let watch = this.watches.get(directory);
    if (watch === undefined) {
      watch = new DirectoryWatch(directory, (file) => this.hint(directory, file), this.wake, {
        ...(targets === undefined ? {} : { targets }),
        onError: () => {
          this.unwatched.add(directory);
          this.directoryHint(directory);
          this.wake();
        },
      });
      this.watches.set(directory, watch);
    }
    const owner = `watch:${directory}`;
    let state: WatchState;
    try {
      state = watch.ensure(targets);
      this.reporter.recover(owner);
    } catch (error) {
      watch.close();
      this.reporter.report(owner, `Agent directory watch ${directory}: ${errorMessage(error)}`);
      state = "unwatched";
    }
    if (state === "unwatched") {
      this.unwatched.add(directory);
    } else {
      this.unwatched.delete(directory);
    }
    return state;
  }

  close(): void {
    this.remoteActors = [];
    this.remoteRuns.clear();
    this.checking = undefined;
    this.observedActors.clear();
    for (const [directory, watch] of this.watches) {
      watch.close();
      this.reporter.recover(`watch:${directory}`);
    }
    this.watches.clear();
    this.unwatched.clear();
    this.directories.clear();
    this.observed.clear();
    this.observerFiles.clear();
    this.observerMembershipIds.clear();
    this.dirtyObserverRunIds.clear();
    this.pending = new Map();
    this.inactive = new Map();
    this.baseDir = "";
    this.baseStamp = undefined;
    this.ids = new Set();
    this.revalidateAll = true;
    this.ownerMembershipHint = false;
    this.membershipHints.clear();
    this.dirtyRunIds.clear();
  }
}
