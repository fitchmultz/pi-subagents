import type { UnknownRecord } from "../../shared/unknown.ts";
import { normalizeSessionInfo, type SessionInfo } from "../types.ts";
import { frameSizeError, intercomMessageSizeBytes } from "./framing.ts";
import { STREAM_SESSION_FRAME_OVERHEAD } from "./session-list.ts";

export function assertSessionInfoFitsFrame(info: SessionInfo): void {
  const listed = {
    ...info,
    lastSeen: Number.MAX_SAFE_INTEGER,
    lastIntercomActivity: Number.MAX_SAFE_INTEGER,
    activeSubagents: Number.MAX_SAFE_INTEGER,
    activeBackgroundJobs: Number.MAX_SAFE_INTEGER,
    lastReader: false,
  };
  const error = frameSizeError(STREAM_SESSION_FRAME_OVERHEAD + intercomMessageSizeBytes(listed));
  if (error) {
    throw error;
  }
}

function resolvedWorkingOnUpdatedAt(
  msg: UnknownRecord,
  previous: SessionInfo,
): number | null | undefined {
  if (msg["workingOn"] === null) {
    return null;
  }
  if (
    typeof msg["workingOn"] === "string" &&
    msg["workingOnUpdatedAt"] === undefined &&
    (previous.workingOn !== msg["workingOn"] || previous.workingOnUpdatedAt === undefined)
  ) {
    return Date.now();
  }
  return undefined;
}

export function releaseMessageSlots(current: number, released: unknown): number {
  if (typeof released !== "number" || released < 0 || !Number.isSafeInteger(current + released)) {
    throw new Error("Invalid hook message capacity");
  }
  return current + released;
}

export function updatedPresence(msg: UnknownRecord, previous: SessionInfo): SessionInfo {
  const update: Record<string, unknown> = {
    ...previous,
    lastSeen: Date.now(),
  };
  for (const key of [
    "name",
    "cwd",
    "status",
    "lastReader",
    "model",
    "projectId",
    "machineKey",
    "repoKey",
    "startedAt",
    "lastIntercomActivity",
    "lastTurnError",
    "gitRepo",
    "gitBranch",
    "workingOn",
    "workingOnUpdatedAt",
    "applicationGuard",
    "activeSubagents",
    "activeBackgroundJobs",
  ]) {
    if (msg[key] !== undefined) {
      update[key] = msg[key];
    }
  }
  for (const key of [
    "applicationGuard",
    "lastTurnError",
    "projectId",
    "machineKey",
    "repoKey",
    "gitRepo",
    "gitBranch",
    "workingOn",
    "workingOnUpdatedAt",
    "activeSubagents",
    "activeBackgroundJobs",
  ]) {
    if (msg[key] === null) {
      delete update[key];
    }
  }
  const updatedAt = resolvedWorkingOnUpdatedAt(msg, previous);
  if (updatedAt === null) {
    delete update["workingOnUpdatedAt"];
  } else if (updatedAt !== undefined) {
    update["workingOnUpdatedAt"] = updatedAt;
  }
  const nextInfo = normalizeSessionInfo(update);
  if (!nextInfo) {
    throw new Error("Invalid presence update");
  }
  return nextInfo;
}
