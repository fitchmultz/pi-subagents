import * as path from "node:path";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "../shared/unknown.ts";
import type { Launch } from "./contracts.ts";
import { conversation, runDirectory } from "./storage.ts";
import { DirectoryWatch, pathStamp, type WatchState } from "./wake.ts";

/** The observer follows active run metadata, not every entry below the owner directory. */
export function observerInputs(base: string, unfinished: readonly Launch[]): ReadonlySet<string> {
  const files = new Set<string>();
  for (const launch of unfinished) {
    const run = runDirectory(base, launch.id);
    files.add(path.join(run, "successor.json"));
    files.add(path.join(run, "escalation.json"));
    files.add(path.join(run, "escalation-resolution.json"));
    const lock = path.join(conversation(base, launch), "actor.lock");
    files.add(lock);
    if (pathStamp(lock) !== "") {
      files.add(path.join(lock, "process.json"));
    }
  }
  return files;
}

/** Owns non-recursive change hints for completion and interactive inventory. */
export class CompletionWatches {
  private readonly watches = new Map<string, DirectoryWatch>();
  private files: ReadonlySet<string> = new Set();
  private readonly reporter: BackgroundReporter;
  private readonly wake: () => void;
  constructor(reporter: BackgroundReporter, wake: () => void) {
    this.reporter = reporter;
    this.wake = wake;
  }

  update(
    base: string,
    legacy: readonly string[],
    files: ReadonlySet<string>,
  ): "poll" | "rescan" | "hints" {
    this.files = files;
    const directories = new Set([base, ...legacy, ...[...files].map((file) => path.dirname(file))]);
    for (const [directory, watch] of this.watches) {
      if (!directories.has(directory)) {
        watch.close();
        this.watches.delete(directory);
        this.reporter.recover(`watch:${directory}`);
      }
    }
    const states = [...directories].map((directory): [string, WatchState] => [
      directory,
      this.ensure(directory, directory === base || legacy.includes(directory)),
    ]);
    if (states.some(([directory, state]) => state === "unwatched" && !legacy.includes(directory))) {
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
    for (const [directory, watch] of this.watches) {
      watch.close();
      this.reporter.recover(`watch:${directory}`);
    }
    this.watches.clear();
    this.files = new Set();
  }
}
