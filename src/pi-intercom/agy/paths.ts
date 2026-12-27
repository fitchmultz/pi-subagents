import * as fs from "node:fs";
import { homedir, uptime } from "node:os";
import { join, resolve, sep } from "node:path";
import { getPiAgentDir } from "../agent-dir.ts";
import { agyControlSocketPath, preparePrivateSocketPath } from "../broker/paths.ts";
import { optionalPositivePid, parseJsonRecord } from "../harness/daemon-protocol.ts";
import {
  captureEndpointIdentity,
  harnessStateDir,
  harnessSubagentsStatusPath,
  isOwnedRegularFile,
  isPidDead,
  listHarnessSubagentsStatuses,
  preparePrivateDir,
  readHarnessSubagentsStatus,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "../harness/paths.ts";
import type { ExternalSubagentsStatus, OwnedEndpoint } from "../harness/types.ts";

export { captureEndpointIdentity, preparePrivateDir, removeOwnedEndpoint, type OwnedEndpoint };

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

function parseConversationIndex(filePath: string): AgyConversationIndex | undefined {
  const parsed = parseJsonRecord(fs.readFileSync(filePath, "utf8"));
  if (!parsed) {
    return;
  }
  const lsPid = optionalPositivePid(parsed, "lsPid");
  const mcpPid = optionalPositivePid(parsed, "mcpPid");
  const { socketPath } = parsed;
  if (
    lsPid === undefined ||
    mcpPid === undefined ||
    typeof socketPath !== "string" ||
    socketPath.includes("\0") ||
    resolve(socketPath) !== socketPath ||
    !socketPath.endsWith(`-agy${sep}ls-${lsPid}.sock`)
  ) {
    return;
  }
  return { socketPath, lsPid, mcpPid };
}

function isLocalIndex(index: AgyConversationIndex): boolean {
  return index.socketPath === agyControlSocketPath(index.lsPid);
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
    const index = parseConversationIndex(filePath);
    return index && isLocalIndex(index) ? index : undefined;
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

type WakeOwner = "live" | { deadIndexMtimeMs: number };

function pruneIndexOwner(
  index: AgyConversationIndex,
  owned: OwnedEndpoint,
  mtimeMs: number,
): WakeOwner {
  const deadLs = isPidDead(index.lsPid);
  const deadMcp = isPidDead(index.mcpPid);
  // The agent directory can be shared across runtimes. Leave another runtime's
  // index and wake ownership intact until both of its processes are gone.
  if (isLocalIndex(index) ? deadLs || deadMcp : deadLs && deadMcp) {
    removeOwnedEndpoint(owned);
    if (deadLs) {
      return { deadIndexMtimeMs: mtimeMs };
    }
  }
  return "live";
}

function maybePruneConversationIndex(
  dir: string,
  name: string,
): readonly [string, WakeOwner] | undefined {
  if (!name.startsWith("conv-") || !name.endsWith(".json")) {
    return undefined;
  }
  const conversationId = name.slice("conv-".length, -".json".length);
  const filePath = join(dir, name);
  if (!isValidConversationId(conversationId) || !isOwnedRegularFile(filePath)) {
    return undefined;
  }
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    const owned = { path: filePath, dev: stat.dev, ino: stat.ino };
    const index = parseConversationIndex(filePath);
    if (index === undefined) {
      removeOwnedEndpoint(owned);
      return undefined;
    }
    return [conversationId, pruneIndexOwner(index, owned, Number(stat.mtimeMs))];
  } catch {
    return undefined;
  }
}

function pruneStaleConversationIndices(): Map<string, WakeOwner> {
  const owners = new Map<string, WakeOwner>();
  const dir = agyStateDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return owners;
  }
  for (const entry of entries) {
    const owner = maybePruneConversationIndex(dir, entry.name);
    if (owner !== undefined) {
      owners.set(...owner);
    }
  }
  return owners;
}

function bootLowerBoundMs(): number | undefined {
  try {
    const now = Date.now();
    const seconds = uptime();
    // Some platforms report only whole seconds. Leave the uncertain boot second alone.
    return seconds > 0 ? now - (seconds + 1) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function isStaleWakeFile(
  filePath: string,
  owner: WakeOwner | undefined,
  bootMs: number | undefined,
): boolean {
  const stat = fs.lstatSync(filePath);
  const pid = parseWakeFilePid(fs.readFileSync(filePath, "utf8"));
  if (pid !== undefined && isPidDead(pid)) {
    return true;
  }
  if (owner === "live") {
    return false;
  }
  if (owner !== undefined && stat.mtimeMs <= owner.deadIndexMtimeMs + 1000) {
    return true;
  }
  // A copied file can preserve an old mtime. Only infer expiry without a live PID.
  return pid === undefined && bootMs !== undefined && Math.max(stat.mtimeMs, stat.ctimeMs) < bootMs;
}

function maybePruneWakeEnvFile(
  dir: string,
  name: string,
  owners: ReadonlyMap<string, WakeOwner>,
  bootMs: number | undefined,
): void {
  if (!name.endsWith(".env")) {
    return;
  }
  const conversationId = name.slice(0, -".env".length);
  const filePath = join(dir, name);
  if (!isValidConversationId(conversationId)) {
    return;
  }
  const owned = captureEndpointIdentity(filePath);
  if (!owned || !isOwnedRegularFile(filePath)) {
    return;
  }
  try {
    if (isStaleWakeFile(filePath, owners.get(conversationId), bootMs)) {
      removeOwnedEndpoint(owned);
    }
  } catch {
    // Ignore racing or unreadable wake files during best-effort pruning.
  }
}

function pruneStaleWakeEnvFiles(owners: ReadonlyMap<string, WakeOwner>): void {
  const dir = agyWakeDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const bootMs = bootLowerBoundMs();
  for (const entry of entries) {
    maybePruneWakeEnvFile(dir, entry.name, owners, bootMs);
  }
}

/** Prunes dead-PID conversation and wake files, plus wake files from previous boots. */
export function pruneStaleAgyFiles(): void {
  pruneStaleWakeEnvFiles(pruneStaleConversationIndices());
}
