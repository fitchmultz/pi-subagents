import * as path from "node:path";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "../shared/unknown.ts";
import { actorKey } from "./actor-spawn.ts";
import type { WaveBudget } from "./completion-budget.ts";
import { notifications, type ActorObservation } from "./notifications.ts";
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
    files.add(path.join(run, "escalation.json"));
    files.add(path.join(run, "escalation-resolution.json"));
    files.add(path.join(run, "telemetry.json"));
    files.add(path.join(run, "waiting.json"));
    files.add(path.join(run, "judge-checkpoints.json"));
    files.add(path.join(run, "judge-unavailable.json"));
  }
  return files;
}

/** Watches the files and remote process births that can change completion inventory. */
export class CompletionWatches {
  private readonly watches = new Map<string, DirectoryWatch>();
  private files: ReadonlySet<string> = new Set();
  private remoteActors: readonly ActorIdentity[] = [];
  private checking: readonly ActorIdentity[] | undefined;
  private observedActors = new Map<string, ActorObservation>();
  private readonly reporter: BackgroundReporter;
  private readonly wake: () => void;
  constructor(reporter: BackgroundReporter, wake: () => void) {
    this.reporter = reporter;
    this.wake = wake;
  }

  scan(
    source: Parameters<typeof notifications>[0],
    base: string,
    owner: string,
    budget?: WaveBudget,
  ): ReturnType<typeof notifications> {
    const result = notifications(source, base, owner, {
      observedActors: this.observedActors,
      waveBudget: budget,
    });
    if (result.outcome.kind === "complete") {
      // A missing result still needs its proof on the next scan. A real result,
      // successor, or removed claim no longer does.
      this.observedActors = result.retainedActors;
    }
    this.remoteActors = result.remoteActors;
    if (this.remoteActors.some((claim) => !this.observedActors.has(actorKey(claim)))) {
      this.checkRemoteActors();
    }
    return result;
  }

  /** A restarted owner has no child handle to publish an exit receipt. Compare births
   * off the scan path; only this attachment and the exact actor generation may use it. */
  checkRemoteActors(): void {
    const actors = this.remoteActors;
    if (actors.length === 0 || this.checking) {
      return;
    }
    this.checking = actors;
    void observeAlive(actors).then(
      (live) => {
        if (this.checking !== actors) {
          return;
        }
        this.checking = undefined;
        actors.forEach((claim, index) => {
          const key = actorKey(claim);
          const alive = live[index];
          if (alive === false || (alive === true && !this.observedActors.has(key))) {
            this.observedActors.set(key, alive ? "live" : Date.now());
            this.wake();
          }
        });
      },
      () => {
        if (this.checking === actors) {
          this.checking = undefined;
          // The recovery probe retries; a failed birth lookup is not a change.
        }
      },
    );
  }

  update(base: string, files: ReadonlySet<string>): "poll" | "rescan" | "hints" {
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
    if (states.some(([, state]) => state === "unwatched")) {
      return "poll";
    }
    return states.some(([, state]) => state === "armed") ? "rescan" : "hints";
  }

  private ensure(directory: string, every: boolean): WatchState {
    let watch = this.watches.get(directory);
    if (watch === undefined) {
      watch = new DirectoryWatch(
        directory,
        (file) => every || file === null || this.files.has(path.join(directory, file)),
        this.wake,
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

  close(): void {
    this.remoteActors = [];
    this.checking = undefined;
    this.observedActors.clear();
    for (const [directory, watch] of this.watches) {
      watch.close();
      this.reporter.recover(`watch:${directory}`);
    }
    this.watches.clear();
    this.files = new Set();
  }
}
