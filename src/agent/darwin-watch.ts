import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { setInterval } from "node:timers";
import { journalStamp, type JournalStat } from "../shared/native-journal.ts";
import { hasErrorCode, isRecord, recordAt } from "../shared/unknown.ts";
import { packageRoot } from "./host.ts";

interface Watch {
  readonly close: () => void;
}

interface NativeWatch extends Watch {
  readonly sync: (paths: Iterable<string>, entryDirectories: Iterable<string>) => void;
}

type NativeWatcher = new (
  changed: (paths: readonly string[], uncertain: ReadonlySet<string>) => void,
  failed: () => void,
) => NativeWatch;
type ChangeHint = string | null;
type Change = (file: ChangeHint) => void;

const DIRECTORY_INTERVAL_MS = 100;
const statWatches = new Set<(exact: boolean) => void>();
let clock: NodeJS.Timeout | undefined;
let native: NativeWatcher | null | undefined;

function isNativeFiles(value: unknown): value is { readonly DarwinPathWatcher: NativeWatcher } {
  return (
    isRecord(value) &&
    value["DARWIN_PATH_WATCH_AVAILABLE"] === true &&
    typeof value["DarwinPathWatcher"] === "function"
  );
}

function findNative(): NativeWatcher | null {
  try {
    const fromSDK = createRequire(join(packageRoot(), "package.json"));
    const manifest = fromSDK.resolve("@earendil-works/chord/package.json");
    const published: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    const entry = recordAt(recordAt(published, "exports"), "./files")?.["import"];
    if (typeof entry !== "string" || !entry.startsWith("./")) {
      return null;
    }
    // Use only the selected host dependency's public files entry, not its internal/native paths.
    const root = dirname(manifest);
    const file = realpathSync(join(root, entry));
    if (!file.startsWith(realpathSync(root) + sep)) {
      return null;
    }
    const files: unknown = createRequire(manifest)(file);
    return isNativeFiles(files) ? files.DarwinPathWatcher : null;
  } catch {
    // Public Pi has no native Chord watcher.
  }
  return null;
}

const statOptions = { bigint: true, throwIfNoEntry: false } as const;

function stamp(stats: JournalStat | undefined): string | undefined {
  return stats === undefined ? undefined : journalStamp(stats);
}

function absent(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
}

async function currentStamp(path: string, exact = false): Promise<string | undefined> {
  try {
    const followed = stamp(await stat(path, statOptions));
    if (followed !== undefined) {
      return followed;
    }
  } catch (error) {
    if (!absent(error)) {
      throw error;
    }
  }
  if (!exact) {
    return undefined;
  }
  try {
    return stamp(await lstat(path, statOptions));
  } catch (error) {
    if (!absent(error)) {
      throw error;
    }
    return undefined;
  }
}

function initialStamp(path: string, exact = false): string | undefined {
  try {
    return (
      stamp(statSync(path, statOptions)) ??
      (exact ? stamp(lstatSync(path, statOptions)) : undefined)
    );
  } catch (error) {
    if (absent(error)) {
      return undefined;
    }
    throw error;
  }
}

function watchStats(
  directory: string,
  targets: ReadonlySet<string> | undefined,
  change: Change,
  fail: () => void,
): Watch {
  // Take the baseline before returning so the first mutation is visible even before the first
  // asynchronous stat. Watch exact paths, or the directory's own stamp, never its full listing.
  let directoryStamp = initialStamp(directory);
  const inputs = [...(targets ?? [])].map((path) => ({
    path,
    file: basename(path),
    stamp: initialStamp(path, true),
  }));
  let checking = false;
  const close = (): void => {
    statWatches.delete(tick);
    if (statWatches.size === 0) {
      clearInterval(clock);
      clock = undefined;
    }
  };
  const poll = async (): Promise<ChangeHint[] | undefined> => {
    const current = await currentStamp(directory);
    if (!statWatches.has(tick)) {
      return [];
    }
    const entriesChanged = current !== directoryStamp;
    directoryStamp = current;
    if (targets === undefined) {
      return entriesChanged ? [null] : [];
    }
    // A missing direct entry cannot appear without altering its parent's stamp. Keep
    // sampling existing files (including dangling symlinks) for in-place writes.
    const values = await Promise.allSettled(
      inputs
        .filter((input) => entriesChanged || input.stamp !== undefined)
        .map(async (input) => ({ input, stamp: await currentStamp(input.path, true) })),
    );
    const changed: ChangeHint[] = [];
    for (const value of values) {
      if (value.status === "rejected") {
        return undefined;
      }
      const { input, stamp: next } = value.value;
      if (next !== input.stamp) {
        input.stamp = next;
        changed.push(input.file);
      }
    }
    return changed;
  };
  const failed = (): void => {
    if (statWatches.has(tick)) {
      close();
      fail();
    }
  };
  const tick = (exact: boolean): void => {
    if (!checking && (exact || targets === undefined)) {
      checking = true;
      void poll().then((changed) => {
        checking = false;
        if (changed === undefined) {
          failed();
          return;
        }
        for (const file of changed) {
          if (!statWatches.has(tick)) {
            break;
          }
          change(file);
        }
      }, failed);
    }
  };
  if (targets === undefined || inputs.length > 0) {
    statWatches.add(tick);
    if (clock === undefined) {
      let exact = false;
      // Match command and completion recovery cadences on one unref'd process clock.
      clock = setInterval(() => {
        exact = !exact;
        for (const check of statWatches) {
          check(exact);
        }
      }, DIRECTORY_INTERVAL_MS).unref();
    }
  }
  return { close };
}

function unsupported(error: unknown): boolean {
  return (
    hasErrorCode(error, "ENOTSUP") ||
    hasErrorCode(error, "EOPNOTSUPP") ||
    (isRecord(error) &&
      (error["errno"] === -constants.errno.EOPNOTSUPP ||
        error["errno"] === -constants.errno.ENOTSUP))
  );
}

/** Darwin-only directory hints without a libuv FSEvents stream. */
export function watchDarwin(
  directory: string,
  targets: ReadonlySet<string> | undefined,
  change: Change,
  fail: () => void,
): Watch {
  if (native === undefined) {
    native = findNative();
  }
  if (native === null) {
    return watchStats(directory, targets, change, fail);
  }
  // An explicit target can be a directory itself; its direct entries then count as changes to it.
  const paths = targets === undefined ? [] : [...targets];
  const entries = targets === undefined ? [directory] : paths;
  let active: Watch | undefined;
  const close = (): void => {
    const previous = active;
    active = undefined;
    previous?.close();
  };
  const switchToStats = (): void => {
    close();
    active = watchStats(directory, targets, change, fail);
  };
  const failed = (): void => {
    close();
    fail();
  };
  const watch = new native((changed, uncertain) => {
    let hints = changed.filter((path) => !uncertain.has(path));
    try {
      // Rebind before publishing a hint, including on uncertain events: a missing edge can
      // appear between the native event and sync. Chord queues a new hint if that route changes.
      watch.sync(paths, entries);
    } catch (error) {
      if (!unsupported(error)) {
        failed();
        return;
      }
      try {
        switchToStats();
      } catch {
        failed();
        return;
      }
      // The stat baseline may already contain the change that caused the failed rebind.
      // The native error does not name a path, so reconcile this scope once after switching.
      hints = targets === undefined ? entries : paths;
    }
    for (const path of hints) {
      if (active === undefined) {
        break;
      }
      change(targets === undefined ? null : basename(path));
    }
  }, failed);
  active = watch;
  try {
    watch.sync(paths, entries);
  } catch (error) {
    if (!unsupported(error)) {
      close();
      throw error;
    }
    switchToStats();
  }
  return { close };
}
