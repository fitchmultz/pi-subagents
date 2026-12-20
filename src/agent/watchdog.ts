import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import type { Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import {
  elapsedTime,
  pauseLabel,
  runAdmission,
  runEscalation,
  runWaiting,
  waitingLabel,
} from "./run-state.ts";
import { runTelemetry } from "./usage.ts";

const WATCHDOG_INTERVAL_MS = 180_000;

function childState(base: string, launch: Launch): string {
  if (runAdmission(base, launch) !== "admitted") {
    return "starting";
  }
  const pause = runEscalation(base, launch, "running");
  if (pause) {
    return `paused: ${pauseLabel(pause)} (checkpointId=${pause.id})`;
  }
  const waiting = runWaiting(base, launch, "running");
  return waiting ? waitingLabel(waiting) : "running";
}

function describe(base: string, launch: Launch, reporter: BackgroundReporter) {
  const { id, name, createdAt } = launch;
  const elapsed = elapsedTime(createdAt, "running", undefined);
  const turns = runTelemetry(base, launch, undefined)?.turns;
  const diagnostic = `watchdog:${id}`;
  let state: string;
  try {
    state = childState(base, launch);
    reporter.recover(diagnostic);
  } catch (error) {
    reporter.report(diagnostic, `Agent watchdog ${id}: ${errorText(error)}`);
    state = "state unavailable";
  }
  return { id, name, elapsed, turns, state };
}

function line({ id, name, elapsed, turns, state }: ReturnType<typeof describe>): string {
  const label = name === undefined ? id : `${id} ${JSON.stringify(name)}`;
  const count = turns === undefined ? undefined : `${turns} ${turns === 1 ? "turn" : "turns"}`;
  return [label, elapsed, count, state].filter(Boolean).join(" · ");
}

/** One deadline per unfinished child, one timer per attached native main. */
export class ChildWatchdog {
  private readonly nextDueAt = new Map<string, number>();
  private readonly active = new Set<string>();
  private timer?: NodeJS.Timeout | undefined;
  private armedFor = Infinity;
  private pendingTurnFlush = false;
  private readonly scan: () => void;
  private readonly reporter: BackgroundReporter;

  constructor(scan: () => void, reporter: BackgroundReporter) {
    this.scan = scan;
    this.reporter = reporter;
  }

  get pending(): boolean {
    return this.pendingTurnFlush;
  }

  sync(unfinished: readonly Launch[], now: number, partial: boolean): void {
    this.active.clear();
    for (const { id } of unfinished) {
      this.active.add(id);
      if (!this.nextDueAt.has(id)) {
        this.nextDueAt.set(id, now + WATCHDOG_INTERVAL_MS);
      }
    }
    // An unreadable row must neither lose its deadline nor be reported from a stale snapshot.
    if (!partial && this.nextDueAt.size !== this.active.size) {
      for (const id of this.nextDueAt.keys()) {
        if (!this.active.has(id)) {
          this.nextDueAt.delete(id);
        }
      }
    }
    this.schedule(now);
  }

  markInspected(ids: readonly string[], now: number): void {
    for (const id of ids) {
      if (this.nextDueAt.has(id)) {
        this.nextDueAt.set(id, now + WATCHDOG_INTERVAL_MS);
      }
    }
    this.schedule(now);
  }

  private schedule(now: number): void {
    let earliest = Infinity;
    for (const id of this.active) {
      earliest = Math.min(earliest, this.nextDueAt.get(id) ?? Infinity);
    }
    if (earliest > now) {
      this.pendingTurnFlush = false;
    }
    if (this.pendingTurnFlush || earliest === this.armedFor) {
      return;
    }
    clearTimeout(this.timer);
    this.armedFor = earliest;
    this.timer =
      earliest === Infinity
        ? undefined
        : setTimeout(this.expire, Math.max(0, earliest - now)).unref();
  }

  private readonly expire = (): void => {
    this.timer = undefined;
    this.armedFor = Infinity;
    this.pendingTurnFlush = true;
    this.scan();
  };

  deliver(pi: ExtensionAPI, base: string, unfinished: readonly Launch[], now: number): void {
    const runs = unfinished.map((launch) => describe(base, launch, this.reporter));
    const activeCount = runs.length;
    const overdueCount = runs.filter(
      ({ id }) => (this.nextDueAt.get(id) ?? Infinity) <= now,
    ).length;
    pi.sendMessage(
      {
        customType: "agent-watchdog",
        display: true,
        content: [
          `Active child check-in (${activeCount} active, ${overdueCount} due)`,
          ...runs.map(line),
          "Inspect suspicious runs with `agent_runs`; steer or stop drift. No need to poll.",
        ].join("\n"),
        details: { activeCount, overdueCount, runs },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
    this.markInspected(
      runs.map(({ id }) => id),
      now,
    );
  }

  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.armedFor = Infinity;
    this.pendingTurnFlush = false;
    this.active.clear();
    this.nextDueAt.clear();
  }
}
