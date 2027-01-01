import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { hasErrorCode } from "../../shared/unknown.ts";
import { BROKER_REGISTRATION_TIMEOUT_MS } from "./connection.ts";
import { getBrokerRuntimeDir } from "./paths.ts";

export const BROKER_TRANSITION_NAME = "broker.transition";

interface TransitionRecord {
  readonly until: number;
  readonly pid?: number;
}

function transitionPath(): string {
  return join(getBrokerRuntimeDir(), BROKER_TRANSITION_NAME);
}

export function readBrokerTransition(): TransitionRecord | undefined {
  const uncertain = { until: Date.now() + BROKER_REGISTRATION_TIMEOUT_MS };
  try {
    const fd = openSync(
      transitionPath(),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        return uncertain;
      }
      const fallback = { until: stat.mtimeMs + BROKER_REGISTRATION_TIMEOUT_MS };
      const buffer = Buffer.alloc(64);
      const bytes = readSync(fd, buffer);
      if (bytes === buffer.length) {
        return fallback;
      }
      const [until, pid] = buffer.toString("utf8", 0, bytes).trim().split("\n").map(Number);
      return until !== undefined &&
        pid !== undefined &&
        Number.isSafeInteger(until) &&
        Number.isSafeInteger(pid) &&
        until > 0 &&
        pid > 0
        ? { until, pid }
        : fallback;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return hasErrorCode(error, "ENOENT") ? undefined : uncertain;
  }
}

export function brokerTransitionActive(): boolean {
  return (readBrokerTransition()?.until ?? 0) > Date.now();
}

/** Only the candidate holding the startup claim writes, before asking to publish. */
export function markBrokerTransition(): number {
  const until = Date.now() + BROKER_REGISTRATION_TIMEOUT_MS;
  const fd = openSync(
    transitionPath(),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    writeFileSync(fd, `${until}\n${process.pid}\n`);
    return until;
  } finally {
    closeSync(fd);
  }
}

/** Call only while holding the claim or from the serving incumbent before resuming admits. */
export function clearBrokerTransition(pid: number): void {
  try {
    if (readBrokerTransition()?.pid === pid) {
      unlinkSync(transitionPath());
    }
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}
