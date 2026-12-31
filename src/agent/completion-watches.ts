import * as path from "node:path";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "../shared/unknown.ts";
import { actorKey } from "./actor-spawn.ts";
import { stalledMarker } from "./activity.ts";
import type { WaveBudget } from "./completion-budget.ts";
import { notifications, type ActorObservation } from "./notifications.ts";
import { stamp } from "./notification-scan-cache.ts";
import { observeAlive, type ActorIdentity } from "./process.ts";
import type { Launch } from "./contracts.ts";
import { runDirectory } from "./storage.ts";
import { DirectoryWatch, type WatchState } from "./wake.ts";

/** The observer follows active run metadata, not every entry below the owner directory. */
export function observerInputs(base: string, active: readonly Launch[]): ReadonlySet<string> {
  const files = new Set<string>();
  for (const launch of active) {
    const run = runDirectory(base, launch.id);
    files.add(path.join(run, "successor.json"));
    files.add(path.join(run, "telemetry.json"));
    files.add(path.join(run, "waiting.json"));
  }
  return files;
}

/** Watches the files and remote process births that can change completion inventory. */
export class CompletionWatches {
  private readonly watches = new Map<string, DirectoryWatch>();
  private files: ReadonlySet<string> = new Set();
  private baseDir = "";
  private revalidateAll = true;
  private readonly dirtyRunIds = new Set<string>();
  private baseStamp = "";
  private remoteActors: readonly ActorIdentity[] = [];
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
    }
  }

  scan(
    source: Parameters<typeof notifications>[0],
    base: string,
    owner: string,
    budget?: WaveBudget,
    deferNotices = false,
  ): ReturnType<typeof notifications> {
    this.baseDir = base;
    const currentBaseStamp = stamp(base) ?? "";
    if (this.baseStamp !== "" && currentBaseStamp !== this.baseStamp) {
      this.revalidateAll = true;
    }
    const result = notifications(source, base, owner, {
      observedActors: this.observedActors,
      waveBudget: budget,
      dirtyRunIds: this.revalidateAll ? undefined : this.dirtyRunIds,
      deferNotices,
    });
    if (result.outcome.kind === "complete") {
      // A missing result still needs its proof on the next scan. A real result,
      // successor, or removed claim no longer does.
      this.observedActors = result.retainedActors;
      this.baseStamp = currentBaseStamp;
      this.revalidateAll = false;
      this.dirtyRunIds.clear();
    }
    this.remoteActors = result.remoteActors;
    if (this.remoteActors.some((claim) => !this.observedActors.has(actorKey(claim)))) {
      this.checkRemoteActors();
    }
    return result;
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
        actors.forEach((claim, index) => {
          const key = actorKey(claim);
          const alive = live[index];
          if (
            (alive === false && typeof this.observedActors.get(key) !== "number") ||
            (alive === true && !this.observedActors.has(key))
          ) {
            this.observedActors.set(key, alive ? "live" : Date.now());
            this.wake();
          }
        });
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

  update(base: string, files: ReadonlySet<string>): "poll" | "rescan" | "hints" {
    this.baseDir = base;
    this.files = files;
    const directories = new Set([base, ...[...files].map((file) => path.dirname(file))]);
    for (const [directory, watch] of this.watches) {
      if (!directories.has(directory)) {
        watch.close();
        this.watches.delete(directory);
        this.reporter.recover(`watch:${directory}`);
      }
    }
    const states = [...directories].map((directory): [string, WatchState] => [
      directory,
      this.ensure(directory, directory === base),
    ]);
    const unwatched = states.filter(([, state]) => state === "unwatched");
    if (unwatched.length > 0) {
      for (const [directory] of unwatched) {
        if (path.dirname(directory) === this.baseDir) {
          this.dirtyRunIds.add(path.basename(directory));
        }
      }
      return "poll";
    }
    return states.some(([, state]) => state === "armed" || state === "changed")
      ? "rescan"
      : "hints";
  }

  private ensure(directory: string, every: boolean): WatchState {
    let watch = this.watches.get(directory);
    if (watch === undefined) {
      watch = new DirectoryWatch(
        directory,
        (file) => {
          if (!every) {
            if (
              file === stalledMarker &&
              this.stallChanged !== undefined &&
              path.dirname(directory) === this.baseDir
            ) {
              this.stallChanged(path.basename(directory));
              return false;
            }
            return file === null || this.files.has(path.join(directory, file));
          }
          this.revalidateAll = true;
          return true;
        },
        () => {
          if (!every && path.dirname(directory) === this.baseDir) {
            this.dirtyRunIds.add(path.basename(directory));
          }
          this.wake();
        },
      );
      this.watches.set(directory, watch);
    }
    const owner = `watch:${directory}`;
    try {
      const state = watch.ensure();
      this.reporter.recover(owner);
      return state;
    } catch (error) {
      watch.close();
      this.reporter.report(owner, `Agent directory watch ${directory}: ${errorMessage(error)}`);
      return "unwatched";
    }
  }

  close(options?: Parameters<DirectoryWatch["close"]>[0]): void {
    this.remoteActors = [];
    this.checking = undefined;
    this.observedActors.clear();
    for (const [directory, watch] of this.watches) {
      watch.close(options);
      this.reporter.recover(`watch:${directory}`);
    }
    this.watches.clear();
    this.files = new Set();
    this.baseDir = "";
    this.revalidateAll = true;
    this.dirtyRunIds.clear();
    this.baseStamp = "";
  }
}
