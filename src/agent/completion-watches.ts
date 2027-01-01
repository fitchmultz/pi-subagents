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
  // Adding or closing a Darwin directory handle restarts libuv's shared
  // FSEvents stream. Keep the owner enrolled while individual runs settle.
  private readonly recursiveOwner = process.platform === "darwin";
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

  invalidate(runId?: string): void {
    if (runId === undefined) {
      this.revalidateAll = true;
    } else {
      this.dirtyRunIds.add(runId);
      // A local launch signal can precede or outlive the owner directory hint.
      if (!this.ids.has(runId)) {
        this.membershipHints.add(runId);
      }
      // A local actor-exit event names its conversation root, not necessarily
      // the attempt that was admitted when it exited.
      this.invalidateDirectory(path.join(this.baseDir, runId));
    }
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
    this.checkUnwatchedInputs();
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
      baseChanged &&
      this.watches.has(this.baseDir) &&
      !this.unwatched.has(this.baseDir) &&
      this.ensure(this.baseDir) === "armed"
    ) {
      this.revalidateAll = true;
    }
    if (
      baseChanged ||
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

  private checkUnwatchedInputs(): void {
    for (const directory of this.unwatched) {
      if (directory !== this.baseDir) {
        this.invalidateDirectory(directory);
      } else if (this.recursiveOwner) {
        // Without the owner stream, no descendant will send its own hint.
        for (const [dir, files] of this.directories) {
          if (dir === directory || this.coveredByOwner(dir)) {
            this.checkInputs(files);
          }
        }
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
    this.indexInputs(base, paths, observerPaths, extraFiles);
    const wanted = new Set([base]);
    for (const directory of this.directories.keys()) {
      if (!this.coveredByOwner(directory)) {
        wanted.add(directory);
      }
    }
    for (const [directory, watch] of this.watches) {
      if (!wanted.has(directory)) {
        watch.close();
        this.watches.delete(directory);
        this.unwatched.delete(directory);
        this.reporter.recover(`watch:${directory}`);
      }
    }
    let rescan = false;
    for (const directory of wanted) {
      if (!this.watches.has(directory) || this.unwatched.has(directory)) {
        const state = this.ensure(directory);
        if (state === "armed" || state === "changed") {
          this.invalidateDirectory(directory);
          rescan = true;
        }
      }
    }
    if (this.unwatched.size > 0) {
      return "poll";
    }
    return rescan ? "rescan" : "hints";
  }

  private coveredByOwner(directory: string): boolean {
    return (
      this.recursiveOwner &&
      directory.startsWith(`${this.baseDir}${path.sep}`) &&
      path.normalize(directory) === directory
    );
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
      if (state === "armed" || (state === "unwatched" && directory !== this.baseDir)) {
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
      return this.memberHint(file);
    }
    return this.fileHint(directory, file);
  }

  private ownerHint(file: string | null): boolean {
    if (file === null || file === "" || file === ".") {
      return this.directoryHint(this.baseDir);
    }
    if (
      file.includes("\0") ||
      file.split(path.sep).some((part) => part === "" || part === "." || part === "..")
    ) {
      return false;
    }
    const changed = path.join(this.baseDir, file);
    const directory = path.dirname(changed);
    // A directory can be both an indexed entry and the parent of other inputs.
    const coarse = this.directories.has(changed) && this.directoryHint(changed);
    const name = path.basename(changed);
    const member = directory === this.baseDir && this.memberHint(name);
    return this.fileHint(directory, name) || coarse || member;
  }

  private memberHint(id: string): boolean {
    // Named membership hints are also needed on coarse-timestamp filesystems.
    this.membershipHints.add(id);
    if (this.ids.has(id)) {
      this.dirtyRunIds.add(id);
      this.observerMembershipIds.add(id);
    }
    return true;
  }

  private directoryHint(directory: string): boolean {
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
    const inputs = this.directories.get(directory);
    if (inputs === undefined) {
      return false;
    }
    if (file === stalledMarker && path.dirname(directory) === this.baseDir) {
      this.stallChanged?.(path.basename(directory));
      return false;
    }
    const changed = path.join(directory, file);
    const ids = inputs.get(changed);
    if (ids === undefined) {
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

  private ensure(directory: string): WatchState {
    let watch = this.watches.get(directory);
    if (watch === undefined) {
      const recursive = this.recursiveOwner && directory === this.baseDir;
      watch = new DirectoryWatch(
        directory,
        (file) => (recursive ? this.ownerHint(file) : this.hint(directory, file)),
        this.wake,
        {
          recursive,
          onError: () => {
            this.unwatched.add(directory);
            this.invalidateDirectory(directory);
            this.wake();
          },
        },
      );
      this.watches.set(directory, watch);
    }
    const owner = `watch:${directory}`;
    let state: WatchState;
    try {
      state = watch.ensure();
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

  close(options?: Parameters<DirectoryWatch["close"]>[0]): void {
    this.remoteActors = [];
    this.remoteRuns.clear();
    this.checking = undefined;
    this.observedActors.clear();
    for (const [directory, watch] of this.watches) {
      watch.close(options);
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
    this.membershipHints.clear();
    this.dirtyRunIds.clear();
  }
}
