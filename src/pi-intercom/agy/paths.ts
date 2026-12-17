import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getPiAgentDir } from "../agent-dir.ts";
import { agyControlSocketPath, preparePrivateSocketPath } from "../broker/paths.ts";
import {
  captureEndpointIdentity,
  harnessStateDir,
  harnessSubagentsStatusPath,
  isOwnedEndpointCurrent,
  isOwnedRegularFile,
  isPidDead,
  listHarnessSubagentsStatuses,
  preparePrivateDir,
  readHarnessSubagentsStatus,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "../harness/paths.ts";
import type {
  ExternalActiveSubagent,
  ExternalSubagentsStatus,
  OwnedEndpoint,
} from "../harness/types.ts";
import { isRecord } from "../validation.ts";

export {
  captureEndpointIdentity,
  isOwnedEndpointCurrent,
  preparePrivateDir,
  removeOwnedEndpoint,
  type OwnedEndpoint,
};

export type AgyActiveSubagent = ExternalActiveSubagent;
export type AgySubagentsStatus = ExternalSubagentsStatus;

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const LOOPBACK_LS_ADDRESS_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/;

export interface AgyWakeCredentials {
  readonly lsAddress: string;
  readonly csrfToken: string;
  readonly agentApiExe?: string | undefined;
}

export interface AgyConversationIndex {
  readonly socketPath: string;
  readonly lsPid: number;
  readonly mcpPid: number;
}

export interface AgentApiInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

declare const conversationIdBrand: unique symbol;
type ConversationId = string & { readonly [conversationIdBrand]: true };

export function isValidConversationId(value: unknown): value is ConversationId {
  return typeof value === "string" && CONVERSATION_ID_RE.test(value);
}

export function agyPeerId(conversationId: string): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  return `agy-${conversationId}`;
}

export function conversationIdFromAgyPeerId(owner: string): string | undefined {
  if (!owner.startsWith("agy-")) {
    return;
  }
  const conversationId = owner.slice("agy-".length);
  return isValidConversationId(conversationId) ? conversationId : undefined;
}

export function agyStateDir(): string {
  return harnessStateDir("agy");
}

export function agyWakeDir(): string {
  return join(getPiAgentDir(), "intercom", "agy-wake");
}

export function agyWakeFilePath(conversationId: string): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  return join(agyWakeDir(), `${conversationId}.env`);
}

export function agyConversationIndexPath(conversationId: string): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  return join(agyStateDir(), `conv-${conversationId}.json`);
}

export function agySubagentsStatusPath(conversationId: string): string {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  return harnessSubagentsStatusPath("agy", conversationId);
}

export function prepareAgyControlSocketPath(lsPid: number): string {
  return preparePrivateSocketPath(agyControlSocketPath(lsPid));
}

function isValidLoopbackAddress(value: string): boolean {
  const match = LOOPBACK_LS_ADDRESS_RE.exec(value);
  if (!match) {
    return false;
  }
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseWakeCredentials(raw: string): AgyWakeCredentials | undefined {
  const values = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const lsAddress = values.get("ANTIGRAVITY_LS_ADDRESS") ?? "";
  const csrfToken = values.get("ANTIGRAVITY_CSRF_TOKEN") ?? "";
  const agentApiExe = values.get("ANTIGRAVITY_AGENTAPI_EXE") ?? "";
  if (!isValidLoopbackAddress(lsAddress) || csrfToken === "") {
    return;
  }
  return {
    lsAddress,
    csrfToken,
    ...(agentApiExe !== "" ? { agentApiExe } : {}),
  };
}

export function readWakeCredentials(conversationId: string): AgyWakeCredentials | undefined {
  if (!isValidConversationId(conversationId)) {
    return;
  }
  const filePath = agyWakeFilePath(conversationId);
  if (!isOwnedRegularFile(filePath)) {
    return;
  }
  try {
    return parseWakeCredentials(fs.readFileSync(filePath, "utf8"));
  } catch {
    return;
  }
}

export function writeConversationIndex(
  conversationId: string,
  entry: AgyConversationIndex,
): OwnedEndpoint | undefined {
  const dir = preparePrivateDir(agyStateDir());
  const target = agyConversationIndexPath(conversationId);
  const tmp = join(dir, `.conv-${conversationId}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  const identity = captureEndpointIdentity(tmp);
  fs.renameSync(tmp, target);
  return identity ? { path: target, dev: identity.dev, ino: identity.ino } : undefined;
}

export function readConversationIndex(conversationId: string): AgyConversationIndex | undefined {
  if (!isValidConversationId(conversationId)) {
    return;
  }
  const filePath = agyConversationIndexPath(conversationId);
  if (!isOwnedRegularFile(filePath)) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      !isRecord(parsed) ||
      typeof parsed.socketPath !== "string" ||
      typeof parsed.lsPid !== "number" ||
      typeof parsed.mcpPid !== "number"
    ) {
      return;
    }
    return { socketPath: parsed.socketPath, lsPid: parsed.lsPid, mcpPid: parsed.mcpPid };
  } catch {
    return;
  }
}

export function writeAgySubagentsStatus(
  conversationId: string,
  entry: AgySubagentsStatus,
): OwnedEndpoint | undefined {
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  return writeHarnessSubagentsStatus("agy", conversationId, entry);
}

export function readAgySubagentsStatus(conversationId: string): AgySubagentsStatus | undefined {
  if (!isValidConversationId(conversationId)) {
    return;
  }
  return readHarnessSubagentsStatus("agy", conversationId);
}

export function listAgySubagentsStatuses(): AgySubagentsStatus[] {
  return listHarnessSubagentsStatuses("agy");
}

export function resolveAgentApiCommand(agentApiExe?: string): AgentApiInvocation {
  if (agentApiExe !== undefined && agentApiExe !== "") {
    return { command: agentApiExe, prefixArgs: ["agentapi"] };
  }
  const wrapper = join(homedir(), ".gemini", "antigravity-cli", "bin", "agentapi");
  if (fs.existsSync(wrapper)) {
    return { command: wrapper, prefixArgs: [] };
  }
  return { command: "agy", prefixArgs: ["agentapi"] };
}

function parseWakeFilePid(raw: string): number | undefined {
  for (const line of raw.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (key === "ANTIGRAVITY_LS_PID" || key === "LS_PID" || key === "PID") {
      const value = Number(line.slice(eq + 1).trim());
      if (Number.isSafeInteger(value) && value > 0) {
        return value;
      }
    }
  }
  return undefined;
}

function parseConvIndexPids(
  filePath: string,
): { readonly lsPid: number; readonly mcpPid: number } | undefined {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(parsed) || typeof parsed.lsPid !== "number" || typeof parsed.mcpPid !== "number") {
    return undefined;
  }
  return { lsPid: parsed.lsPid, mcpPid: parsed.mcpPid };
}

function maybePruneConversationIndex(
  dir: string,
  name: string,
): readonly [string, number] | undefined {
  if (!name.startsWith("conv-") || !name.endsWith(".json")) {
    return undefined;
  }
  const conversationId = name.slice("conv-".length, -".json".length);
  const filePath = join(dir, name);
  if (!isValidConversationId(conversationId) || !isOwnedRegularFile(filePath)) {
    return undefined;
  }
  try {
    const stat = fs.lstatSync(filePath);
    const pids = parseConvIndexPids(filePath);
    if (pids === undefined) {
      return undefined;
    }
    const deadLs = isPidDead(pids.lsPid);
    if (!deadLs && !isPidDead(pids.mcpPid)) {
      return undefined;
    }
    fs.rmSync(filePath, { force: true });
    return deadLs ? [conversationId, stat.mtimeMs] : undefined;
  } catch {
    return undefined;
  }
}

function pruneStaleConversationIndices(): Map<string, number> {
  const deadLsMtimes = new Map<string, number>();
  const dir = agyStateDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return deadLsMtimes;
  }
  for (const entry of entries) {
    const pruned = maybePruneConversationIndex(dir, entry.name);
    if (pruned !== undefined) {
      deadLsMtimes.set(pruned[0], pruned[1]);
    }
  }
  return deadLsMtimes;
}

function maybePruneWakeEnvFile(
  dir: string,
  name: string,
  deadLsMtimes: ReadonlyMap<string, number>,
): void {
  if (!name.endsWith(".env")) {
    return;
  }
  const conversationId = name.slice(0, -".env".length);
  const filePath = join(dir, name);
  if (!isValidConversationId(conversationId) || !isOwnedRegularFile(filePath)) {
    return;
  }
  try {
    const stat = fs.lstatSync(filePath);
    const pid = parseWakeFilePid(fs.readFileSync(filePath, "utf8"));
    const deadConvMtime = deadLsMtimes.get(conversationId);
    const deadByPid = pid !== undefined && isPidDead(pid);
    const deadByConv = deadConvMtime !== undefined && stat.mtimeMs <= deadConvMtime + 1000;
    if (deadByPid || deadByConv) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {
    // Ignore racing or unreadable wake files during best-effort pruning.
  }
}

function pruneStaleWakeEnvFiles(deadLsMtimes: ReadonlyMap<string, number>): void {
  const dir = agyWakeDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    maybePruneWakeEnvFile(dir, entry.name, deadLsMtimes);
  }
}

/** Prunes stale dead-PID `agy/conv-*.json` and `agy-wake/*.env` files from prior crashed runs. */
export function pruneStaleAgyFiles(): void {
  const deadLsMtimes = pruneStaleConversationIndices();
  pruneStaleWakeEnvFiles(deadLsMtimes);
}
