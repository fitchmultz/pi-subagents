import * as path from "node:path";
import { localActorAlive } from "../../agent/actor-spawn.ts";
import { successorSchema, type Launch, type Waiting } from "../../agent/contracts.ts";
import { plainText } from "../../agent/journal-tail.ts";
import { actor, observeAlive } from "../../agent/process.ts";
import { runWaiting } from "../../agent/run-state.ts";
import { read, runDirectory } from "../../agent/storage.ts";
import {
  isOwnedEndpointCurrent,
  isPidDead,
  readHarnessSubagentsStatusWithIdentity,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "./paths.ts";
import type { ExternalActiveSubagent, HarnessKind, OwnedEndpoint } from "./types.ts";

interface ActiveCandidate {
  readonly launch: Launch;
  readonly identity: NonNullable<ReturnType<typeof actor>>;
}

function hasSuccessor(base: string, runId: string): boolean {
  return (
    read(path.join(runDirectory(base, runId), "successor.json"), successorSchema) !== undefined
  );
}

function waitingSummary(waiting: Waiting | undefined): string | undefined {
  if (waiting === undefined) {
    return;
  }
  const first = plainText(waiting.work[0]?.description ?? "", 40);
  if (first === "") {
    return "background work";
  }
  return waiting.work.length > 1 ? `${first} (+${waiting.work.length - 1})` : first;
}

function toActiveSubagent(base: string, candidate: ActiveCandidate): ExternalActiveSubagent {
  const { launch, identity } = candidate;
  const name = launch.name === undefined ? "" : plainText(launch.name, 80);
  const waiting = readWaitingSummary(base, launch);
  return {
    id: launch.id,
    ...(name !== "" ? { name } : {}),
    provider: launch.provider,
    model: launch.model,
    thinking: launch.persistent === true ? "persistent" : launch.thinking,
    ...(launch.persistent === true ? { persistent: true } : {}),
    ...(launch.readOnly === true ? { readOnly: true as const } : {}),
    status: "running",
    pid: identity.pid,
    createdAt: launch.createdAt,
    ...(waiting !== undefined ? { waiting } : {}),
  };
}

function readWaitingSummary(base: string, launch: Launch): string | undefined {
  try {
    return waitingSummary(runWaiting(base, launch, "running"));
  } catch {
    // Corrupt wait metadata cannot hide an otherwise live child.
    return undefined;
  }
}

function compareActive(a: ExternalActiveSubagent, b: ExternalActiveSubagent): number {
  const created = b.createdAt - a.createdAt;
  return created !== 0 ? created : a.id.localeCompare(b.id);
}

function watchPathsFor(base: string, active: readonly ExternalActiveSubagent[]): string[] {
  return active.map((entry) => path.join(runDirectory(base, entry.id), "waiting.json"));
}

export class ExternalSubagentsStatusPublisher {
  private readonly harness: HarnessKind;
  private readonly sessionId: string | undefined;
  private readonly owner: string;
  private readonly base: string;
  private ownedEndpoint: OwnedEndpoint | undefined;
  private lastSignature: string | undefined;
  private activePids: readonly number[] = [];
  private activeWatchPaths: readonly string[] = [];
  private epoch = 0;
  private closed = false;

  constructor(options: {
    readonly harness: HarnessKind;
    readonly sessionId: string | undefined;
    readonly owner: string;
    readonly base: string;
  }) {
    this.harness = options.harness;
    this.sessionId = options.sessionId;
    this.owner = options.owner;
    this.base = options.base;
  }

  extraObservedPaths(): readonly string[] {
    return this.ownedEndpoint === undefined
      ? this.activeWatchPaths
      : [...this.activeWatchPaths, this.ownedEndpoint.path];
  }

  hasStaleState(): boolean {
    return (
      (this.ownedEndpoint !== undefined && !isOwnedEndpointCurrent(this.ownedEndpoint)) ||
      this.activePids.some((pid) => isPidDead(pid))
    );
  }

  sync(unfinished: readonly Launch[]): void {
    if (this.closed || this.sessionId === undefined) {
      return;
    }
    const candidates = this.collectCandidates(unfinished);
    const localStates = candidates.map((candidate) => localActorAlive(candidate.identity));
    if (localStates.every((state) => state !== undefined)) {
      this.epoch += 1;
      const live = candidates.filter((_candidate, index) => localStates[index] === true);
      this.commit(live);
      return;
    }
    const epoch = ++this.epoch;
    void observeAlive(candidates.map((candidate) => candidate.identity))
      .then((verdicts) => {
        if (this.closed || epoch !== this.epoch) {
          return;
        }
        const live = candidates.filter((_candidate, index) => verdicts[index] === true);
        this.commit(live);
      })
      .catch(() => {
        // Status snapshots are best-effort and never interfere with run reconciliation.
      });
  }

  private collectCandidates(unfinished: readonly Launch[]): ActiveCandidate[] {
    const candidates: ActiveCandidate[] = [];
    for (const launch of unfinished) {
      try {
        if (hasSuccessor(this.base, launch.id)) {
          continue;
        }
        const identity = actor(this.base, launch);
        if (identity !== undefined) {
          candidates.push({ launch, identity });
        }
      } catch {
        // One unreadable child record cannot hide its siblings.
      }
    }
    return candidates;
  }

  private commit(live: readonly ActiveCandidate[]): void {
    if (this.closed || this.sessionId === undefined) {
      return;
    }
    const active = live
      .map((candidate) => toActiveSubagent(this.base, candidate))
      .sort(compareActive);
    this.activePids = active.map((entry) => entry.pid);
    this.activeWatchPaths = watchPathsFor(this.base, active);
    if (active.length === 0) {
      this.clearStatusFile(true);
      this.lastSignature = "";
      return;
    }
    const signature = JSON.stringify(active);
    if (signature === this.lastSignature && isOwnedEndpointCurrent(this.ownedEndpoint)) {
      return;
    }
    try {
      this.ownedEndpoint = writeHarnessSubagentsStatus(this.harness, this.sessionId, {
        version: 1,
        harness: this.harness,
        conversationId: this.sessionId,
        owner: this.owner,
        mcpPid: process.pid,
        updatedAt: Date.now(),
        activeCount: active.length,
        active,
      });
      this.lastSignature = signature;
    } catch {
      // Status file publication is best-effort and must never break completion delivery.
    }
  }

  private clearStatusFile(pruneStale: boolean): void {
    if (this.ownedEndpoint !== undefined) {
      removeOwnedEndpoint(this.ownedEndpoint);
      this.ownedEndpoint = undefined;
      return;
    }
    if (!pruneStale || this.sessionId === undefined) {
      return;
    }
    const existing = readHarnessSubagentsStatusWithIdentity(this.harness, this.sessionId);
    if (existing === undefined) {
      return;
    }
    if (
      existing.status.mcpPid === process.pid ||
      isPidDead(existing.status.mcpPid) ||
      existing.status.activeCount === 0
    ) {
      removeOwnedEndpoint(existing.endpoint);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.epoch += 1;
    this.activePids = [];
    this.activeWatchPaths = [];
    this.lastSignature = undefined;
    this.clearStatusFile(false);
  }
}
