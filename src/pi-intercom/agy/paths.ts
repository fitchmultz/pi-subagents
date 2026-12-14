import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { arr, compile, int, lit, num, obj, opt, str } from "@earendil-works/pi-schema";
import { hasErrorCode } from "../../shared/unknown.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { agyControlSocketPath, preparePrivateSocketPath } from "../broker/paths.ts";
import { isRecord } from "../validation.ts";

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

export interface AgyActiveSubagent {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly persistent?: true | undefined;
  readonly readOnly?: true | undefined;
  readonly status: "running";
  readonly pid: number;
  readonly createdAt: number;
  readonly paused?: string | undefined;
  readonly waiting?: string | undefined;
}

export interface AgySubagentsStatus {
  readonly version: 1;
  readonly conversationId: string;
  readonly owner: string;
  readonly mcpPid: number;
  readonly updatedAt: number;
  readonly activeCount: number;
  readonly active: readonly AgyActiveSubagent[];
}

export interface OwnedEndpoint {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface AgentApiInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

export function isValidConversationId(value: unknown): value is string {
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

export function preparePrivateDir(directory: string): string {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`Unsafe intercom agy directory: ${directory}`);
  }
  fs.chmodSync(directory, 0o700);
  return directory;
}

export function agyStateDir(): string {
  return join(getPiAgentDir(), "intercom", "agy");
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
  return join(agyStateDir(), `subagents-${conversationId}.json`);
}

export function prepareAgyControlSocketPath(lsPid: number): string {
  return preparePrivateSocketPath(agyControlSocketPath(lsPid));
}

function isOwnedRegularFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    const uid = process.getuid?.();
    return stat.isFile() && !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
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

export function captureEndpointIdentity(filePath: string): OwnedEndpoint | undefined {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      return;
    }
    return { path: filePath, dev: stat.dev, ino: stat.ino };
  } catch {
    return;
  }
}

export function isOwnedEndpointCurrent(owned: OwnedEndpoint | undefined): boolean {
  if (!owned) {
    return false;
  }
  try {
    const current = fs.lstatSync(owned.path, { bigint: true, throwIfNoEntry: false });
    return current?.dev === owned.dev && current.ino === owned.ino;
  } catch {
    return false;
  }
}

export function removeOwnedEndpoint(owned: OwnedEndpoint | undefined): void {
  if (!owned || !isOwnedEndpointCurrent(owned)) {
    return;
  }
  try {
    fs.unlinkSync(owned.path);
  } catch {
    // A missing or unreadable endpoint is not ours to remove.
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

const agyActiveSubagentSchema = obj(
  {
    id: str({ minLength: 1 }),
    name: opt(str()),
    provider: str(),
    model: str(),
    thinking: str(),
    persistent: opt(lit(true)),
    readOnly: opt(lit(true)),
    status: lit("running"),
    pid: int({ minimum: 1 }),
    createdAt: num(),
    paused: opt(str()),
    waiting: opt(str()),
  },
  { open: true },
);

const agySubagentsStatusSchema = obj(
  {
    version: lit(1),
    conversationId: str({ minLength: 4 }),
    owner: str({ minLength: 1 }),
    mcpPid: int({ minimum: 1 }),
    updatedAt: num(),
    activeCount: int({ minimum: 0 }),
    active: arr(agyActiveSubagentSchema),
  },
  { open: true },
);

const agySubagentsStatusValidator = compile(agySubagentsStatusSchema);

function parseAgySubagentsStatus(raw: unknown): AgySubagentsStatus | undefined {
  const checked = agySubagentsStatusValidator.validate(raw);
  if (!checked.ok || !isValidConversationId(checked.value.conversationId)) {
    return;
  }
  return {
    ...checked.value,
    activeCount: checked.value.active.length,
  };
}

export function writeAgySubagentsStatus(
  conversationId: string,
  entry: AgySubagentsStatus,
): OwnedEndpoint | undefined {
  const dir = preparePrivateDir(agyStateDir());
  const target = agySubagentsStatusPath(conversationId);
  const tmp = join(dir, `.subagents-${conversationId}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    const identity = captureEndpointIdentity(tmp);
    fs.renameSync(tmp, target);
    return identity ? { path: target, dev: identity.dev, ino: identity.ino } : undefined;
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors if temp file was not created.
    }
    throw error;
  }
}

export function readAgySubagentsStatus(conversationId: string): AgySubagentsStatus | undefined {
  if (!isValidConversationId(conversationId)) {
    return;
  }
  const filePath = agySubagentsStatusPath(conversationId);
  if (!isOwnedRegularFile(filePath)) {
    return;
  }
  try {
    return parseAgySubagentsStatus(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return;
  }
}

export function listAgySubagentsStatuses(): AgySubagentsStatus[] {
  const dir = agyStateDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const statuses: AgySubagentsStatus[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith("subagents-") || !entry.name.endsWith(".json")) {
      continue;
    }
    const conversationId = entry.name.slice("subagents-".length, -".json".length);
    const parsed = readAgySubagentsStatus(conversationId);
    if (parsed !== undefined) {
      statuses.push(parsed);
    }
  }
  return statuses.sort((a, b) => b.updatedAt - a.updatedAt);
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

function isPidDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasErrorCode(error, "ESRCH");
  }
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
