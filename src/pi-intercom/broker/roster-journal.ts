import type { RosterVersion, SessionInfo } from "../types.ts";

export interface RosterListing {
  readonly rows: Array<SessionInfo | string>;
  readonly version: RosterVersion;
}

/** One bounded journal per roster, independent of the number or age of its readers. */
export class RosterJournal<T> {
  private readonly changes = new Map<number, T>();
  revision = 0;

  record(change: T, active: number): number {
    this.changes.set(++this.revision, change);
    // Leave room for the last removal even when the roster has become empty.
    while (this.changes.size > active + 1) {
      const oldest = this.changes.keys().next();
      if (oldest.done !== true) {
        this.changes.delete(oldest.value);
      }
    }
    return this.revision;
  }

  since(revision: number | undefined): T[] | undefined {
    if (
      revision === undefined ||
      revision < this.revision - this.changes.size ||
      revision > this.revision
    ) {
      return;
    }
    const changes: T[] = [];
    for (let index = revision + 1; index <= this.revision; index++) {
      const change = this.changes.get(index);
      if (change !== undefined) {
        changes.push(change);
      }
    }
    return changes;
  }
}
