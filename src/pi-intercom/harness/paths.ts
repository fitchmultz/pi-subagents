import { randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import type { Server, Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { arr, compile, int, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { isChildProcessZombie } from "../../shared/post-exit-stdio-guard.ts";
import { hasErrorCode } from "../../shared/unknown.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { MAX_FRAME_SIZE_BYTES } from "../broker/framing.ts";
import { reapRefusedSocket } from "../broker/paths.ts";
import { BoundedLineBuffer } from "./line-buffer.ts";
import {
  EXTERNAL_HARNESS_KINDS,
  harnessDisplayLabel,
  isValidExternalSessionId,
  type ExternalSubagentsStatus,
  type HarnessKind,
  type OwnedEndpoint,
} from "./types.ts";

const externalActiveSubagentSchema = obj(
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
    waiting: opt(str()),
  },
  { open: true },
);

const externalSubagentsStatusSchema = obj(
  {
    version: lit(1),
    harness: opt(union([lit("agy"), lit("claude"), lit("codex")])),
    conversationId: str({ minLength: 4 }),
    owner: str({ minLength: 1 }),
    mcpPid: int({ minimum: 1 }),
    updatedAt: num(),
    activeCount: int({ minimum: 0 }),
    active: arr(externalActiveSubagentSchema),
  },
  { open: true },
);

const externalSubagentsStatusValidator = compile(externalSubagentsStatusSchema);
const MAX_SUBAGENTS_STATUS_BYTES = MAX_FRAME_SIZE_BYTES;

export function preparePrivateDir(directory: string): string {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  if (O_DIRECTORY > 0 && O_NOFOLLOW > 0) {
    const fd = fs.openSync(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      verifyPrivateDir(directory, stat);
      if ((stat.mode & 0o777) !== 0o700) {
        fs.fchmodSync(fd, 0o700);
      }
    } finally {
      fs.closeSync(fd);
    }
  } else {
    const stat = fs.lstatSync(directory);
    verifyPrivateDir(directory, stat);
    if ((stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(directory, 0o700);
    }
  }
  return directory;
}

function verifyPrivateDir(directory: string, stat: fs.Stats): void {
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`Unsafe intercom directory: ${directory}`);
  }
}

export function isOwnedRegularFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    const uid = process.getuid?.();
    return stat.isFile() && !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
}

function readBoundedFile(fd: number, limit: number, size: number): string | undefined {
  const output = new BoundedLineBuffer(limit);
  let remaining = limit + 1;
  let request = Math.min(size + 1, 64 * 1024, remaining);
  while (remaining > 0) {
    const chunk = Buffer.allocUnsafe(request);
    const count = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (count === 0) {
      return output.take();
    }
    if (!output.append(chunk.subarray(0, count))) {
      return undefined;
    }
    remaining -= count;
    request = Math.min(64 * 1024, remaining);
  }
  return undefined;
}

export function readOwnedRegularText(
  filePath: string,
  limit: number,
):
  | { readonly text: string; readonly stat: fs.BigIntStats; readonly endpoint: OwnedEndpoint }
  | undefined {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (!(O_NOFOLLOW > 0 && O_NONBLOCK > 0) && !isOwnedRegularFile(filePath)) {
    return;
  }
  let fd: number;
  try {
    fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const uid = process.getuid?.();
    if (!stat.isFile() || (uid !== undefined && Number(stat.uid) !== uid) || stat.size > limit) {
      return;
    }
    const text = readBoundedFile(fd, limit, Number(stat.size));
    return text === undefined
      ? undefined
      : { text, stat, endpoint: { path: filePath, dev: stat.dev, ino: stat.ino } };
  } catch {
    return;
  } finally {
    fs.closeSync(fd);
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

export async function listenControlServer(server: Server, path: string): Promise<OwnedEndpoint> {
  // libuv unlinks the bind name on close, even if a successor now owns it.
  const directory = dirname(path);
  for (const name of fs.readdirSync(directory)) {
    if (name.startsWith(".bind-")) {
      await reapRefusedSocket(join(directory, name), Infinity).catch(() => {
        // A concurrent publisher can rename its socket during the probe.
      });
    }
  }
  const candidate = join(directory, `.bind-${randomBytes(3).toString("base64url")}`);
  server.listen(candidate);
  await once(server, "listening");
  try {
    fs.chmodSync(candidate, 0o600);
    const { dev, ino } = fs.lstatSync(candidate, { bigint: true });
    // rename alone would replace another publisher. Claim the name exclusively
    // with a link that already serves connections, including on Termux.
    fs.symlinkSync(candidate, path);
    const claim = captureEndpointIdentity(path);
    try {
      fs.renameSync(candidate, path);
    } catch (error) {
      removeOwnedEndpoint(claim);
      throw error;
    }
    return { path, dev, ino };
  } catch (error) {
    if (server.listenerCount("error") === 0) {
      server.on("error", () => {
        // Prevent unhandled async errors while the caller disposes the failed listener.
      });
    }
    throw error;
  }
}

export async function closeControlServer(
  server: Server | null,
  endpoint: OwnedEndpoint | null,
  sockets: ReadonlySet<Socket>,
  drainMs = 0,
): Promise<void> {
  const closed = server?.[Symbol.asyncDispose]();
  removeOwnedEndpoint(endpoint ?? undefined);
  const timer = new AbortController();
  try {
    if (closed !== undefined && drainMs > 0 && sockets.size > 0) {
      await Promise.race([closed, delay(drainMs, undefined, { signal: timer.signal })]);
    }
  } finally {
    timer.abort();
    for (const socket of sockets) {
      socket.destroy();
    }
    await closed;
  }
}

export function isPidMissing(pid: number): boolean {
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

export function isPidDead(pid: number): boolean {
  return isPidMissing(pid) || (process.platform === "linux" && isChildProcessZombie(pid));
}

export function harnessStateDir(harness: HarnessKind): string {
  return join(getPiAgentDir(), "intercom", harness);
}

export function harnessSubagentsStatusPath(harness: HarnessKind, sessionId: string): string {
  if (!isValidExternalSessionId(sessionId)) {
    throw new Error(`Invalid ${harnessDisplayLabel(harness)} session ID: ${sessionId}`);
  }
  return join(harnessStateDir(harness), `subagents-${sessionId}.json`);
}

function parseExternalSubagentsStatus(raw: unknown): ExternalSubagentsStatus | undefined {
  const checked = externalSubagentsStatusValidator.validate(raw);
  if (!checked.ok || !isValidExternalSessionId(checked.value.conversationId)) {
    return;
  }
  return {
    ...checked.value,
    activeCount: checked.value.active.length,
  };
}

export function writeHarnessSubagentsStatus(
  harness: HarnessKind,
  sessionId: string,
  entry: ExternalSubagentsStatus,
): OwnedEndpoint | undefined {
  const dir = preparePrivateDir(harnessStateDir(harness));
  const target = harnessSubagentsStatusPath(harness, sessionId);
  const tmp = join(dir, `.subagents-${sessionId}.${process.pid}.tmp`);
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

export function readHarnessSubagentsStatusWithIdentity(
  harness: HarnessKind,
  sessionId: string,
): { readonly status: ExternalSubagentsStatus; readonly endpoint: OwnedEndpoint } | undefined {
  if (!isValidExternalSessionId(sessionId)) {
    return;
  }
  const filePath = harnessSubagentsStatusPath(harness, sessionId);
  const file = readOwnedRegularText(filePath, MAX_SUBAGENTS_STATUS_BYTES);
  if (file === undefined) {
    return;
  }
  try {
    const status = parseExternalSubagentsStatus(JSON.parse(file.text));
    return status === undefined ? undefined : { status, endpoint: file.endpoint };
  } catch {
    return;
  }
}

export function readHarnessSubagentsStatus(
  harness: HarnessKind,
  sessionId: string,
): ExternalSubagentsStatus | undefined {
  return readHarnessSubagentsStatusWithIdentity(harness, sessionId)?.status;
}

export function listHarnessSubagentsStatuses(harness: HarnessKind): ExternalSubagentsStatus[] {
  const dir = harnessStateDir(harness);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const statuses: ExternalSubagentsStatus[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith("subagents-") || !entry.name.endsWith(".json")) {
      continue;
    }
    const sessionId = entry.name.slice("subagents-".length, -".json".length);
    const existing = readHarnessSubagentsStatusWithIdentity(harness, sessionId);
    if (existing === undefined) {
      continue;
    }
    if (isPidDead(existing.status.mcpPid)) {
      removeOwnedEndpoint(existing.endpoint);
    } else {
      statuses.push(existing.status);
    }
  }
  return statuses.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listAllHarnessSubagentsStatuses(): ExternalSubagentsStatus[] {
  const statuses: ExternalSubagentsStatus[] = [];
  for (const harness of EXTERNAL_HARNESS_KINDS) {
    statuses.push(...listHarnessSubagentsStatuses(harness));
  }
  return statuses.sort((a, b) => b.updatedAt - a.updatedAt);
}
