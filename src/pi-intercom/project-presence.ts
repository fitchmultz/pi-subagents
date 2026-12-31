import { addAbortListener } from "node:events";
import {
  GIT_QUERY_TIMEOUT_MS,
  incompleteGitLookup,
  readNativeGitHeadSnapshot,
  resolveGitHeadContext,
  type NativeGitHeadSnapshot,
  type SessionGitContext,
} from "./session-targets.ts";
import type { PresencePatch } from "./transport.ts";

export function projectPresence(
  cwd: string,
  git?: SessionGitContext,
): Pick<PresencePatch, "cwd" | "projectId" | "repoKey" | "gitRepo" | "gitBranch"> {
  return {
    cwd,
    projectId: git?.projectId ?? null,
    repoKey: git?.repoKey ?? null,
    gitRepo: git?.gitRepo ?? null,
    gitBranch: git?.gitBranch ?? null,
  };
}

interface ProjectPresenceOwner {
  /** Undefined when the owner has no live checkout. */
  readonly cwd: () => string | undefined;
  readonly context: () => SessionGitContext | undefined;
  readonly publish: (context: SessionGitContext) => void;
}

/** A connected peer owns its checkout cache, in-flight lookup, and one idle retry. */
export class ProjectGitRefresh {
  private readonly owner: ProjectPresenceOwner;
  private cached?: { readonly cwd: string; readonly snapshot: NativeGitHeadSnapshot } | undefined;
  private pending?:
    | {
        readonly cwd: string;
        readonly controller: AbortController;
        readonly task: Promise<void>;
      }
    | undefined;
  private retry?: NodeJS.Timeout | undefined;

  constructor(owner: ProjectPresenceOwner) {
    this.owner = owner;
  }

  seed(cwd: string, snapshot: NativeGitHeadSnapshot | null): void {
    this.cached = snapshot === null ? undefined : { cwd, snapshot };
  }

  private unchanged(cwd: string, snapshot: NativeGitHeadSnapshot | null): boolean {
    if (snapshot === null || this.cached?.cwd !== cwd) {
      return false;
    }
    const cached = this.cached.snapshot;
    if (cached.headPath === null || snapshot.headPath === null) {
      return cached.headPath === snapshot.headPath;
    }
    return (
      cached.checkout === snapshot.checkout &&
      cached.headContent === snapshot.headContent &&
      cached.config === snapshot.config &&
      cached.worktreeConfig === snapshot.worktreeConfig &&
      cached.originFiles.length === snapshot.originFiles.length &&
      snapshot.originFiles.every(({ file, stamp }, index) => {
        const previous = cached.originFiles[index];
        return stamp !== undefined && file === previous?.file && stamp === previous.stamp;
      })
    );
  }

  private async run(
    cwd: string,
    controller: AbortController,
    force: boolean,
    retry: boolean,
  ): Promise<void> {
    const { signal } = controller;
    try {
      const snapshot = await readNativeGitHeadSnapshot(
        cwd,
        this.cached?.cwd === cwd ? this.cached.snapshot : undefined,
      );
      if (signal.aborted || (!force && this.unchanged(cwd, snapshot))) {
        return;
      }
      const { context, headSnapshot } = await resolveGitHeadContext(
        cwd,
        snapshot,
        signal,
        this.owner.context(),
      );
      if (this.owner.cwd() !== cwd) {
        return;
      }
      signal.throwIfAborted();
      this.seed(cwd, headSnapshot);
      this.owner.publish(context);
      if (retry) {
        this.retryIncomplete(cwd);
      }
    } catch {
      // Git metadata is best-effort and never interrupts peer work.
    } finally {
      if (this.pending?.controller === controller) {
        this.pending = undefined;
      } else {
        // A request already waiting on this lookup must see its replacement.
        await this.pending?.task;
      }
    }
  }

  retryIncomplete(cwd: string): void {
    if (this.owner.context()?.[incompleteGitLookup] !== true) {
      return;
    }
    this.retry ??= setTimeout(() => {
      this.retry = undefined;
      if (this.owner.cwd() === cwd) {
        this.refresh(false, false).catch(() => {
          // Keep the next natural refresh available if the idle retry fails.
        });
      }
    }, GIT_QUERY_TIMEOUT_MS).unref();
  }

  refresh(force = false, retry = true): Promise<void> {
    const cwd = this.owner.cwd();
    if (cwd === undefined) {
      return Promise.resolve();
    }
    if (this.pending?.cwd === cwd && (!force || this.owner.context()?.cwd !== cwd)) {
      return this.pending.task;
    }
    const replaced = this.cancel();
    const controller = new AbortController();
    const task = this.run(cwd, controller, force || replaced, retry);
    this.pending = { cwd, controller, task };
    return task;
  }

  async wait(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const task = this.refresh();
    if (signal === undefined) {
      await task;
      return;
    }
    // Cancelling a request stops its wait, not a lookup shared by the peer.
    const { promise, reject } = Promise.withResolvers<never>();
    using _listener = addAbortListener(signal, () => reject(signal.reason));
    await Promise.race([task, promise]);
  }

  cancel(): boolean {
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.pending === undefined) {
      return false;
    }
    this.pending.controller.abort();
    this.pending = undefined;
    return true;
  }

  reset(): void {
    this.cancel();
    this.cached = undefined;
  }
}
