import * as fs from "node:fs";
import assert from "node:assert/strict";
import { watchDarwin } from "./darwin-watch.ts";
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
        readonly watcher: { close: () => void };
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
  private targets: Set<string> | undefined;
  constructor(
    directory: string,
    relevant: (file: string | null) => boolean,
    wake: () => void,
    { onError = wake, targets }: { onError?: () => void; targets?: ReadonlySet<string> } = {},
  ) {
    this.directory = directory;
    this.relevant = relevant;
    this.wake = wake;
    this.onError = onError;
    this.targets = targets === undefined ? undefined : new Set(targets);
  }
  ensure(targets?: ReadonlySet<string>): WatchState {
    const stat = fs.statSync(this.directory, { bigint: true, throwIfNoEntry: false });
    const identity = stat?.isDirectory() === true ? `${stat.dev}:${stat.ino}` : "";
    const checked = this.checked;
    this.checked = stat === undefined ? "" : `${identity}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const retarget = this.updateTargets(targets);
    if (this.state.kind === "armed" && identity === this.state.identity) {
      if (
        this.state.backoffMs > INITIAL_WATCH_RETRY_MS &&
        performance.now() - this.state.armedAt >= this.state.backoffMs
      ) {
        this.state.backoffMs = INITIAL_WATCH_RETRY_MS;
      }
      if (retarget) {
        // A new target set does not invalidate the identity of the watched directory.
        const { backoffMs } = this.state;
        this.close();
        if (this.arm(identity, backoffMs) === "unwatched") {
          return "unwatched";
        }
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
  private updateTargets(targets: ReadonlySet<string> | undefined): boolean {
    if (
      process.platform !== "darwin" ||
      targets === undefined ||
      (this.targets?.size === targets.size && this.targets.isSupersetOf(targets))
    ) {
      return false;
    }
    this.targets = new Set(targets);
    return true;
  }
  private arm(identity: string, backoffMs: number): WatchState {
    try {
      const change = (file: string | null): void => {
        if (this.state.kind === "armed" && watcher === this.state.watcher) {
          this.state.backoffMs = INITIAL_WATCH_RETRY_MS;
          if (this.relevant(file)) {
            this.wake();
          }
        }
      };
      const fail = (): void => {
        if (this.state.kind === "armed" && watcher === this.state.watcher) {
          const retryMs = this.state.backoffMs;
          this.state = {
            kind: "polling",
            identity,
            retryAt: performance.now() + retryMs,
            backoffMs: retryMs,
          };
          watcher.close();
          this.onError();
        }
      };
      const watcher =
        process.platform === "darwin"
          ? watchDarwin(this.directory, this.targets, change, fail)
          : fs
              .watch(this.directory, { persistent: false }, (_event, file) => change(file))
              .on("error", fail);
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
  close(): void {
    if (this.state.kind === "armed") {
      const { watcher } = this.state;
      this.state = { kind: "unarmed" };
      watcher.close();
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
