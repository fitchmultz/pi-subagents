import * as fs from "node:fs";
import assert from "node:assert/strict";
import { fileStamp, missing } from "./storage.ts";

/** Identity and change stamp of a path; "" when absent. */
export function pathStamp(file: string): string {
  try {
    return fileStamp(file) ?? "";
  } catch {
    return "unreadable";
  }
}

/**
 * `armed`: hints start now, so reconcile anything published earlier.
 * `changed`: the directory's own entries changed since the previous check, which also
 * covers hints the OS dropped.
 */
export type WatchState = "unwatched" | "armed" | "changed" | "watching";

const INITIAL_WATCH_RETRY_MS = 1000;
const MAX_WATCH_RETRY_MS = 60_000;

/** Native change hints for one directory identity; owners still reconcile canonical files. */
export class DirectoryWatch {
  private state:
    | { readonly kind: "unarmed" }
    | {
        readonly kind: "polling";
        readonly identity: string;
        readonly retryAt: number;
        readonly backoffMs: number;
      }
    | {
        readonly kind: "armed";
        readonly watcher: fs.FSWatcher;
        readonly identity: string;
        readonly armedAt: number;
        backoffMs: number;
      } = {
    kind: "unarmed",
  };
  private checked = "";
  private readonly directory: string;
  private readonly relevant: (file: string | null) => boolean;
  private readonly wake: () => void;
  private readonly onError: () => void;
  private readonly recursive: boolean;
  constructor(
    directory: string,
    relevant: (file: string | null) => boolean,
    wake: () => void,
    { onError = wake, recursive = false }: { onError?: () => void; recursive?: boolean } = {},
  ) {
    this.directory = directory;
    this.relevant = relevant;
    this.wake = wake;
    this.onError = onError;
    this.recursive = recursive;
  }
  ensure(): WatchState {
    const stat = fs.statSync(this.directory, { bigint: true, throwIfNoEntry: false });
    const identity = stat?.isDirectory() === true ? `${stat.dev}:${stat.ino}` : "";
    const checked = this.checked;
    this.checked = stat === undefined ? "" : `${identity}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (this.state.kind === "armed" && identity === this.state.identity) {
      if (
        this.state.backoffMs > INITIAL_WATCH_RETRY_MS &&
        performance.now() - this.state.armedAt >= this.state.backoffMs
      ) {
        this.state.backoffMs = INITIAL_WATCH_RETRY_MS;
      }
      return checked === this.checked ? "watching" : "changed";
    }
    // A replaced directory may leave the watch attached to the old inode.
    this.close();
    if (identity === "") {
      this.state = { kind: "unarmed" };
      return "unwatched";
    }
    if (this.state.kind === "polling") {
      if (identity !== this.state.identity) {
        this.state = { kind: "unarmed" };
        return this.arm(identity, INITIAL_WATCH_RETRY_MS);
      }
      if (performance.now() < this.state.retryAt) {
        return "unwatched";
      }
      return this.arm(identity, Math.min(this.state.backoffMs * 2, MAX_WATCH_RETRY_MS));
    }
    return this.arm(identity, INITIAL_WATCH_RETRY_MS);
  }
  private arm(identity: string, backoffMs: number): WatchState {
    try {
      const watcher = fs.watch(
        this.directory,
        { persistent: false, recursive: this.recursive },
        (_event, file) => {
          if (this.state.kind === "armed" && watcher === this.state.watcher) {
            this.state.backoffMs = INITIAL_WATCH_RETRY_MS;
            if (this.relevant(file)) {
              this.wake();
            }
          }
        },
      );
      watcher.on("error", () => {
        if (this.state.kind === "armed" && watcher === this.state.watcher) {
          const retryMs = this.state.backoffMs;
          watcher.close();
          this.state = {
            kind: "polling",
            identity,
            retryAt: performance.now() + retryMs,
            backoffMs: retryMs,
          };
          this.onError();
        }
      });
      this.state = { kind: "armed", watcher, identity, armedAt: performance.now(), backoffMs };
      return "armed";
    } catch (error) {
      // Unsupported platforms and watch limits keep their owner's polling fallback.
      this.state = missing(error)
        ? { kind: "unarmed" }
        : {
            kind: "polling",
            identity,
            retryAt: performance.now() + backoffMs,
            backoffMs,
          };
      return "unwatched";
    }
  }
  close({ abandon = false }: { readonly abandon?: boolean } = {}): void {
    if (this.state.kind === "armed") {
      const { watcher } = this.state;
      this.state = { kind: "unarmed" };
      if (abandon && process.platform === "darwin") {
        // FSEventStreamStop can block the main thread during process exit.
        watcher.removeAllListeners();
        watcher.on("error", () => undefined);
        watcher.unref();
      } else {
        watcher.close();
      }
    }
  }
}

/** A coalesced wake for one owner loop; raised until that loop takes it. */
export class Wake {
  private raised = true;
  private resolve?: (() => void) | undefined;
  readonly raise = (): void => {
    this.raised = true;
    this.resolve?.();
  };
  take(): boolean {
    const raised = this.raised;
    this.raised = false;
    return raised;
  }
  /** Returns at once for a wake raised since the last take. */
  async sleep(ms: number): Promise<void> {
    assert.equal(this.resolve, undefined, "A Wake belongs to one waiting owner loop.");
    if (this.raised) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<"woken" | "elapsed">();
    const timer = setTimeout(() => {
      resolve("elapsed");
    }, ms);
    this.resolve = () => {
      resolve("woken");
    };
    await promise;
    clearTimeout(timer);
    this.resolve = undefined;
  }
}
