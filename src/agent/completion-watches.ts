import * as path from "node:path";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "../shared/unknown.ts";
import { actorKey } from "./actor-spawn.ts";
import type { WaveBudget } from "./completion-budget.ts";
import { notifications, type ActorObservation } from "./notifications.ts";
import {
  drainNoteEvents,
  noteEventsBaseline,
  noteEventsInfo,
  OVERSEER_NOTE_EVENTS,
  stamp,
  type NoteEventsInfo,
} from "./notification-scan-cache.ts";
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
  private baseDir = "";
  private revalidateAll = true;
  private readonly dirtyRunIds = new Set<string>();
  private noteEventsOffset = 0;
  private noteEventsIdentity = "";
  private noteEventsStamp = "";
  private hasRuns = false;
  private baseStamp = "";
  private noteExpiry: number | undefined;
  private remoteActors: readonly ActorIdentity[] = [];
  private checking: readonly ActorIdentity[] | undefined;
  private observedActors = new Map<string, ActorObservation>();
  private readonly reporter: BackgroundReporter;
  private readonly wake: () => void;
  constructor(reporter: BackgroundReporter, wake: () => void) {
    this.reporter = reporter;
    this.wake = wake;
  }

  get lateNoteExpiry(): number | undefined {
    return this.noteExpiry;
  }

  get observesLateNotes(): boolean {
    return this.hasRuns;
  }

  invalidate(runId?: string): void {
    if (runId === undefined) {
      this.revalidateAll = true;
    } else {
      this.dirtyRunIds.add(runId);
    }
  }

  private noteEventsInvalidated(drained: ReturnType<typeof drainNoteEvents>): drained is undefined {
    if (drained === undefined) {
      return true;
    }
    if (this.noteEventsIdentity !== "" && drained.identity !== this.noteEventsIdentity) {
      return true;
    }
    return (
      drained.offset === this.noteEventsOffset &&
      drained.size === this.noteEventsOffset &&
      this.noteEventsStamp !== "" &&
      drained.stamp !== this.noteEventsStamp
    );
  }

  private handleNoteEventsChange(directory: string): boolean {
    const drained = drainNoteEvents(directory, this.noteEventsOffset);
    if (this.noteEventsInvalidated(drained)) {
      this.revalidateAll = true;
      return true;
    }
    if (drained.offset > this.noteEventsOffset) {
      this.noteEventsOffset = drained.offset;
      this.noteEventsIdentity = drained.identity;
      this.noteEventsStamp = drained.stamp;
      for (const runId of drained.runIds) {
        this.dirtyRunIds.add(runId);
      }
      return drained.runIds.length > 0;
    }
    return false;
  }

  private noteEventsChanged(currentEvents: NoteEventsInfo | undefined): boolean {
    if (currentEvents === undefined) {
      return true;
    }
    if (this.noteEventsIdentity !== "" && currentEvents.identity !== this.noteEventsIdentity) {
      return true;
    }
    if (currentEvents.size < this.noteEventsOffset) {
      return true;
    }
    return (
      currentEvents.size === this.noteEventsOffset &&
      this.noteEventsStamp !== "" &&
      currentEvents.stamp !== this.noteEventsStamp
    );
  }

  private syncNoteEvents(
    base: string,
    currentBaseStamp: string,
    currentEvents: NoteEventsInfo | undefined,
  ) {
    if (this.revalidateAll) {
      return;
    }
    if (currentEvents === undefined || this.noteEventsChanged(currentEvents)) {
      this.revalidateAll = true;
      return;
    }
    if (currentEvents.size > this.noteEventsOffset) {
      this.consumeNoteEvents(base);
    }
    if (this.baseStamp !== "" && currentBaseStamp !== this.baseStamp) {
      this.revalidateAll = true;
    }
  }

  private consumeNoteEvents(base: string): void {
    const drained = drainNoteEvents(base, this.noteEventsOffset);
    if (
      drained === undefined ||
      (this.noteEventsIdentity !== "" && drained.identity !== this.noteEventsIdentity)
    ) {
      this.revalidateAll = true;
      return;
    }
    if (drained.offset > this.noteEventsOffset) {
      this.noteEventsOffset = drained.offset;
      this.noteEventsIdentity = drained.identity;
      this.noteEventsStamp = drained.stamp;
      for (const runId of drained.runIds) {
        this.dirtyRunIds.add(runId);
      }
    }
  }

  scan(
    source: Parameters<typeof notifications>[0],
    base: string,
    owner: string,
    budget?: WaveBudget,
  ): ReturnType<typeof notifications> {
    this.baseDir = base;
    const currentBaseStamp = stamp(base) ?? "";
    const currentEvents = noteEventsInfo(base);
    this.syncNoteEvents(base, currentBaseStamp, currentEvents);
    const eventsBefore = this.revalidateAll ? noteEventsBaseline(base) : undefined;
    const result = notifications(source, base, owner, {
      observedActors: this.observedActors,
      waveBudget: budget,
      dirtyRunIds: this.revalidateAll ? undefined : this.dirtyRunIds,
    });
    if (result.outcome.kind === "complete") {
      // A missing result still needs its proof on the next scan. A real result,
      // successor, or removed claim no longer does.
      this.observedActors = result.retainedActors;
      this.noteExpiry = result.lateNoteExpiry;
      this.baseStamp = currentBaseStamp;
      this.hasRuns = result.outcome.completedIds.size > 0 || result.outcome.unfinished.length > 0;
      if (eventsBefore !== undefined) {
        this.noteEventsOffset = eventsBefore.offset;
        this.noteEventsIdentity = eventsBefore.identity;
        this.noteEventsStamp = eventsBefore.stamp;
      }
      this.revalidateAll = false;
      this.dirtyRunIds.clear();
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
    if (states.some(([, state]) => state === "unwatched")) {
      this.revalidateAll = true;
      return "poll";
    }
    return states.some(([, state]) => state === "armed") ? "rescan" : "hints";
  }

  private ensure(directory: string, every: boolean): WatchState {
    let watch = this.watches.get(directory);
    if (watch === undefined) {
      watch = new DirectoryWatch(
        directory,
        (file) => {
          if (!every) {
            return file === null || this.files.has(path.join(directory, file));
          }
          if (file === OVERSEER_NOTE_EVENTS) {
            return this.handleNoteEventsChange(directory);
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
    this.baseDir = "";
    this.revalidateAll = true;
    this.dirtyRunIds.clear();
    this.noteEventsOffset = 0;
    this.noteEventsIdentity = "";
    this.noteEventsStamp = "";
    this.hasRuns = false;
    this.baseStamp = "";
    this.noteExpiry = undefined;
  }
}
