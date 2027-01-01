import * as fs from "node:fs";
import * as path from "node:path";
import { captureJournalPrefix } from "../shared/journal-prefix.ts";
import { randomUUID } from "node:crypto";
import type { Schema, Static, Validator } from "@earendil-works/pi-schema";
import { readJsonProjection } from "../shared/journal-frames.ts";
import type { Projection } from "../shared/json-projection.ts";
import { stableManagedGitPath } from "../shared/runtime-module-path.ts";
import { assertValid } from "../shared/schema.ts";
import { journalStamp } from "../shared/native-journal.ts";
import {
  admissionSchema,
  COMMAND_METADATA_KEYS,
  commandMetadataSchema,
  launchSchema,
  successorSchema,
  type Command,
  type Launch,
  type Result,
} from "./contracts.ts";
import { hasErrorCode } from "../shared/unknown.ts";
import { syncParentDirectory, syncParentDirectoryAsync } from "../shared/sync-directory.ts";
import { availableSDKRoot, runtimeEntry, tryAvailableSDKRoot } from "./host.ts";
import { enrollInventory, notifyInventory } from "./inventory-events.ts";

export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function read<T>(
  file: string,
  schema: Schema<T> | Validator<T>,
  select?: Projection,
): T | undefined {
  let value: unknown;
  try {
    value = readJsonProjection(file, select);
  } catch (error) {
    if (missing(error)) {
      return;
    }
    throw error;
  }
  assertValid(schema, value);
  return value;
}

function publishExclusive(temp: string, file: string): boolean {
  try {
    fs.linkSync(temp, file);
    return false;
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOTSUP"].some((code) => hasErrorCode(error, code))) {
      throw error;
    }
    fs.symlinkSync(path.basename(temp), file);
    return true;
  }
}

function publication(file: string, exclusive: boolean) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.${exclusive ? "data" : "tmp"}`;
  return {
    temp,
    publish: () => {
      if (exclusive) {
        return publishExclusive(temp, file);
      }
      fs.renameSync(temp, file);
      return true;
    },
  };
}

export function write(file: string, value: unknown, exclusive = false): void {
  writeAtomic(file, `${JSON.stringify(value)}\n`, { exclusive });
}

export function writeText(file: string, text: string, exclusive = false): void {
  writeAtomic(file, text, { exclusive, durable: true });
}

/** Live display only. Readers tolerate missing snapshots after a crash. */
export function writeLiveSnapshot(file: string, value: unknown): void {
  writeLiveSnapshotText(file, `${JSON.stringify(value)}\n`);
}

export function writeLiveSnapshotText(file: string, text: string): void {
  writeAtomic(file, text, { durable: false });
}

function writeAtomic(
  file: string,
  text: string,
  {
    exclusive = false,
    durable = true,
  }: { readonly exclusive?: boolean; readonly durable?: boolean },
): void {
  const { temp, publish } = publication(file, exclusive);
  const fd = fs.openSync(temp, "wx", 0o600);
  let retained = false;
  try {
    try {
      fs.writeFileSync(fd, text);
      if (durable) {
        fs.fsyncSync(fd);
      }
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve the primary write or fsync error.
      }
      throw error;
    }
    fs.closeSync(fd);
    retained = publish();
  } finally {
    if (!retained) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Ignore temp cleanup failures once committed or after an earlier error.
      }
    }
  }
  // Flush the final link count too: exclusive readers require a single link.
  if (durable) {
    syncParentDirectory(file);
  }
}

/** Flush an atomic publication without blocking other conversations. */
export async function writeDurableRecord(
  file: string,
  value: unknown,
  {
    exclusive = false,
    beforePublish,
  }: { readonly exclusive?: boolean; readonly beforePublish?: () => void } = {},
): Promise<void> {
  const { temp, publish } = publication(file, exclusive);
  const handle = await fs.promises.open(temp, "wx", 0o600);
  let retained = false;
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value)}\n`);
      await handle.sync();
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // Preserve the primary write or sync error.
      }
      throw error;
    }
    await handle.close();
    beforePublish?.();
    retained = publish();
  } finally {
    if (!retained) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Ignore temp cleanup failures once committed or after an earlier error.
      }
    }
  }
  await syncParentDirectoryAsync(file);
}

const UUID_DATA = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.data$/;

/** Recognize only a completed exclusive publication, including its private Termux backing file. */
export function exclusivePublication(file: string): readonly string[] | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry || entry.uid !== process.getuid?.()) {
    return;
  }
  const ownedFile = (stat: fs.Stats | undefined) =>
    stat?.isFile() === true &&
    stat.nlink === 1 &&
    stat.uid === entry.uid &&
    (stat.mode & 0o022) === 0;
  if (!entry.isSymbolicLink()) {
    // linkSync publishes before the writer removes its second link.
    return ownedFile(entry) ? [file] : undefined;
  }
  const target = fs.readlinkSync(file);
  const prefix = `${path.basename(file)}.`;
  if (!target.startsWith(prefix) || !UUID_DATA.test(target.slice(prefix.length))) {
    return;
  }
  const data = path.join(path.dirname(file), target);
  return ownedFile(fs.lstatSync(data, { throwIfNoEntry: false })) ? [file, data] : undefined;
}

export function safeId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error("Invalid run/session ID.");
  }
  return id;
}

export function ownerDirectory(agentDir: string, owner: string): string {
  return path.join(agentDir, "sessions", "agent-runs", safeId(owner));
}

export function runDirectory(base: string, id: string): string {
  return path.join(base, safeId(id));
}

const MIN_RUN_PREFIX_HEX = 8;
export const RUN_ID_HELP = `Use agent_runs list and copy the full run UUID or a unique prefix of at least ${MIN_RUN_PREFIX_HEX} hex digits, not the display name.`;

export function isHexRunPrefix(id: string): boolean {
  return (
    /^[0-9a-fA-F][0-9a-fA-F-]*$/.test(id) && id.replaceAll("-", "").length >= MIN_RUN_PREFIX_HEX
  );
}

export function hasSavedLaunch(base: string, id: string): boolean {
  return (
    fs.lstatSync(path.join(runDirectory(base, id), "launch.json"), { throwIfNoEntry: false }) !==
    undefined
  );
}

export function resolveRunPrefix(id: string, candidates: () => string[]): string | undefined {
  if (!isHexRunPrefix(id)) {
    return;
  }
  const prefix = id.toLowerCase();
  const matches = candidates().filter((candidate) => candidate.toLowerCase().startsWith(prefix));
  if (matches.length > 1) {
    const sorted = matches.toSorted();
    throw new Error(
      `Ambiguous run ID prefix ${JSON.stringify(id)}; matches ${sorted.length} runs: ${sorted.join(", ")}. Pass a longer prefix or the full run UUID.`,
    );
  }
  return matches[0];
}

const LOWER_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function resolveRunId(base: string, id: string): string {
  try {
    safeId(id);
  } catch {
    throw new Error(`Invalid run ID. ${RUN_ID_HELP}`);
  }
  if (LOWER_UUID.test(id) && hasSavedLaunch(base, id)) {
    return id;
  }
  const match = resolveRunPrefix(id, () => list(base));
  if (match !== undefined) {
    return match;
  }
  if (hasSavedLaunch(base, id)) {
    return id;
  }
  throw new Error(`Missing saved launch for ${JSON.stringify(id)}. ${RUN_ID_HELP}`);
}

export function savedLaunch(base: string, id: string, owner: string): Launch {
  const launch = read(path.join(runDirectory(base, id), "launch.json"), launchSchema);
  if (!launch || launch.id !== id || launch.owner !== owner) {
    throw new Error("Missing saved launch or foreign run owner; nothing was launched.");
  }
  return launch;
}

export function withRuntime(
  launch: Launch,
  sdk = tryAvailableSDKRoot(launch.sdk) ?? launch.sdk,
): Launch {
  const stable = stableManagedGitPath(launch.entry, true);
  // Leave SDK errors to the worker, after it captures the parked generation.
  return {
    ...launch,
    entry: fs.existsSync(stable) ? stable : runtimeEntry(),
    sdk,
  };
}

export function launchAt(base: string, id: string, owner: string): Launch {
  return withRuntime(savedLaunch(base, id, owner));
}

export interface SuccessorOptions {
  /** Reuse a known receipt anchor rather than capturing a redundant observation watermark. */
  readonly predecessorTerminalEntryId?: string | undefined;
  /** Overrides inherited working directory on the successor. */
  readonly cwd?: string | undefined;
  /** Overrides inherited project trust on the successor when `cwd` changes. */
  readonly trusted?: boolean | undefined;
  /** Overrides inherited model provider on the successor. */
  readonly provider?: string | undefined;
  /** Overrides inherited model ID on the successor. */
  readonly model?: string | undefined;
  /** Overrides inherited read-only flag on the successor (`false` clears it). */
  readonly readOnly?: boolean | undefined;
  /** Overrides inherited thinking level on the successor. */
  readonly thinking?: Launch["thinking"] | undefined;
  readonly persistent?: boolean | undefined;
}

function buildSuccessorLaunch(input: {
  readonly launch: Launch;
  readonly id: string;
  readonly prompt: string;
  readonly options: SuccessorOptions | undefined;
}): Launch {
  const { launch, id, prompt } = input;
  const opts = input.options ?? {};
  const persistent = opts.persistent ?? launch.persistent;
  // Historical launches are open for reading, but new ones only carry known fields.
  return {
    version: launch.version,
    id,
    rootId: launch.rootId,
    predecessor: launch.id,
    owner: launch.owner,
    cwd: opts.cwd ?? launch.cwd,
    explicitCwd: opts.cwd !== undefined,
    agentDir: launch.agentDir,
    sdk: availableSDKRoot(launch.sdk),
    entry: runtimeEntry(),
    sessionFile: launch.sessionFile,
    sessionId: launch.sessionId,
    prompt,
    context: launch.context,
    ...(launch.forkParentEntryId === undefined
      ? {}
      : { forkParentEntryId: launch.forkParentEntryId }),
    provider: opts.provider ?? launch.provider,
    model: opts.model ?? launch.model,
    thinking: opts.thinking ?? launch.thinking,
    ...(persistent === undefined ? {} : { persistent }),
    trusted: opts.trusted ?? launch.trusted,
    ...(launch.name === undefined ? {} : { name: launch.name }),
    ...((opts.readOnly ?? launch.readOnly) === true ? { readOnly: true } : {}),
    createdAt: Date.now(),
  };
}

export function successor(
  base: string,
  launch: Launch,
  prompt: string,
  options?: SuccessorOptions,
): Launch | undefined {
  const successorPath = path.join(runDirectory(base, launch.id), "successor.json");
  if (fs.lstatSync(successorPath, { throwIfNoEntry: false }) !== undefined) {
    return undefined;
  }
  const id = randomUUID();
  const predecessorJournalPrefix =
    options?.predecessorTerminalEntryId === undefined
      ? captureJournalPrefix(launch.sessionFile)
      : undefined;
  const next = {
    ...buildSuccessorLaunch({ launch, id, prompt, options }),
    ...(predecessorJournalPrefix === undefined ? {} : { predecessorJournalPrefix }),
  };
  fs.mkdirSync(runDirectory(base, id), { mode: 0o700 });
  try {
    write(path.join(runDirectory(base, id), "launch.json"), next, true);
    write(successorPath, { id }, true);
  } catch (error) {
    fs.rmSync(runDirectory(base, id), { recursive: true });
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
    return undefined;
  }
  enrollInventory(base, id);
  return next;
}

function* launchChain(
  base: string,
  initial: Launch,
  loaded?: ReadonlyMap<string, Launch>,
  load: InventoryReader["metadata"] = read,
): Generator<Launch> {
  const seen = new Set<string>();
  let launch = initial;
  for (;;) {
    if (seen.has(launch.id)) {
      throw new Error("Cyclic saved continuation.");
    }
    seen.add(launch.id);
    yield launch;
    const next = load(path.join(runDirectory(base, launch.id), "successor.json"), successorSchema);
    if (!next) {
      return;
    }
    const cached = loaded?.get(next.id);
    launch =
      cached !== undefined && cached.owner === initial.owner
        ? cached
        : savedLaunch(base, next.id, initial.owner);
  }
}

export function latestSaved(
  base: string,
  initial: Launch,
  loaded?: ReadonlyMap<string, Launch>,
  load?: InventoryReader["metadata"],
): Launch {
  let last = initial;
  for (const launch of launchChain(base, initial, loaded, load)) {
    last = launch;
  }
  return last;
}

export function latest(base: string, initial: Launch): Launch {
  const last = latestSaved(base, initial);
  return last === initial ? initial : withRuntime(last);
}

/** A pruned checkout loses its selector metadata. Only this conversation identifies its entries. */
export function savedEntries(
  dir: string,
  session: Pick<Launch, "sessionId" | "sessionFile">,
): ReadonlySet<string> {
  const base = path.dirname(dir);
  const root = savedLaunch(base, path.basename(dir), path.basename(base));
  const entries = new Set<string>();
  for (const launch of launchChain(base, root)) {
    if (
      launch.rootId !== root.id ||
      launch.sessionId !== session.sessionId ||
      launch.sessionFile !== session.sessionFile
    ) {
      throw new Error("Saved launch does not belong to this conversation.");
    }
    entries.add(launch.entry);
  }
  return entries;
}

export function conversation(base: string, launch: Launch): string {
  return runDirectory(base, launch.rootId);
}

export function readCommandMetadata(
  file: string,
): Static<typeof commandMetadataSchema> | undefined {
  return read(
    file,
    commandMetadataSchema,
    (keys) =>
      keys.length === 0 || (keys.length === 1 && COMMAND_METADATA_KEYS.has(String(keys[0]))),
  );
}

/** Identity and change stamp of a path; undefined when absent. */
export function fileStamp(file: string): string | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && journalStamp(stat);
}

export function readAdmission(file: string): Static<typeof admissionSchema> | undefined {
  return read(file, admissionSchema);
}

type FileFacts<T> = Map<string, { stamp: string; value: T }>;
type FileReader<T> = (file: string, load: () => T | undefined) => T | undefined;

// Each attachment retains only successful, stable reads visited in the current listing.
// A fresh map also prevents an overlapping or detached listing from repopulating a new one.
export function inventoryFiles<T>(
  caches = new WeakMap<object, FileFacts<T>>(),
): (scope: object) => FileReader<T> {
  return (scope) => {
    const previous = caches.get(scope);
    const next: FileFacts<T> = new Map();
    caches.set(scope, next);
    return (file, load) => fact(previous, next, file, load);
  };
}

// stat follows Termux publication links.
function fact<T>(
  previous: FileFacts<T> | undefined,
  next: FileFacts<T>,
  file: string,
  load: () => T | undefined,
): T | undefined {
  const stamp = fileStamp(file);
  if (stamp === undefined) {
    return;
  }
  const cached = previous?.get(file);
  if (cached?.stamp === stamp) {
    next.set(file, cached);
    return cached.value;
  }
  const value = load();
  if (value !== undefined && fileStamp(file) === stamp) {
    // Projected strings may be slices of a large JSON chunk containing prompts or billing data.
    next.set(file, { stamp, value: structuredClone(value) });
  }
  return value;
}

function boundedPrefix(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const prefix = text.slice(0, limit);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

/** Inventory readers need no prompt or unknown extension fields. */
export function inventoryLaunch(launch: Launch): Launch {
  return {
    version: launch.version,
    id: launch.id,
    rootId: launch.rootId,
    owner: launch.owner,
    cwd: launch.cwd,
    agentDir: launch.agentDir,
    sdk: launch.sdk,
    entry: launch.entry,
    sessionFile: launch.sessionFile,
    sessionId: launch.sessionId,
    context: launch.context,
    provider: launch.provider,
    model: launch.model,
    thinking: launch.thinking,
    trusted: launch.trusted,
    createdAt: launch.createdAt,
    prompt: "",
    ...(launch.name === undefined ? {} : { name: boundedPrefix(launch.name, 256) }),
    ...(launch.predecessor === undefined ? {} : { predecessor: launch.predecessor }),
    ...(launch.forkParentEntryId === undefined
      ? {}
      : { forkParentEntryId: launch.forkParentEntryId }),
    ...(launch.readOnly === true ? { readOnly: true } : {}),
    ...(launch.persistent === true ? { persistent: true } : {}),
  };
}

function inventoryResult(result: Result | undefined): Result | undefined {
  if (!result) {
    return;
  }
  const { id, owner, status, endedAt, error, telemetry } = result;
  return {
    id,
    owner,
    status,
    endedAt,
    ...(error === undefined ? {} : { error: boundedPrefix(error, 2048) }),
    ...(telemetry === undefined ? {} : { telemetry }),
  };
}

const metadata = inventoryFiles<unknown>();
const launches = inventoryFiles<Launch>();
const results = inventoryFiles<Result>();
const commands = inventoryFiles<Static<typeof commandMetadataSchema>>();
const admissions = inventoryFiles<Static<typeof admissionSchema>>();
const membership = new WeakMap<object, FileFacts<readonly string[]>>();
const directories = inventoryFiles(membership);

/** Local publications also invalidate membership on coarse-timestamp filesystems. */
export function invalidateInventoryMembership(scope: object): void {
  membership.delete(scope);
}

export interface InventoryReader {
  readonly scope: object;
  readonly ids: readonly string[];
  readonly metadata: <T>(file: string, schema: Schema<T> | Validator<T>) => T | undefined;
  readonly commandNames: (directory: string) => readonly string[];
  readonly launch: (id: string) => Launch | undefined;
  readonly result: (id: string, load: () => Result | undefined) => Result | undefined;
  readonly command: typeof readCommandMetadata;
  readonly admission: typeof readAdmission;
}

export function inventoryReader(scope: object, base: string, owner: string): InventoryReader {
  const metadataFile = metadata(scope);
  const launchFile = launches(scope);
  const resultFile = results(scope);
  const command = commands(scope);
  const admission = admissions(scope);
  const directory = directories(scope);
  return {
    scope,
    // Directory stamps prove membership only. An in-place edit (or a file
    // replaced inside a run) never changes the owner's directory stamp.
    ids: directory(base, () => runDirectories(base)) ?? [],
    commandNames: (dir) =>
      directory(dir, () => {
        try {
          return fs.readdirSync(dir);
        } catch (error) {
          if (missing(error)) {
            return;
          }
          throw error;
        }
      }) ?? [],
    metadata<T>(file: string, schema: Schema<T> | Validator<T>) {
      const value = metadataFile(file, () => read(file, schema));
      if (value === undefined) {
        return;
      }
      assertValid(schema, value);
      return structuredClone(value);
    },
    launch(id: string) {
      // Directory entries can include unrelated folders. Check membership before parsing the ID.
      const file = path.join(base, id, "launch.json");
      const launch = launchFile(file, () => {
        const parsed = read(path.join(runDirectory(base, id), "launch.json"), launchSchema);
        if (!parsed) {
          return;
        }
        if (parsed.id !== id || parsed.owner !== owner) {
          throw new Error("Missing saved launch or foreign run owner.");
        }
        return inventoryLaunch(parsed);
      });
      if (!launch && !fs.lstatSync(file, { throwIfNoEntry: false })) {
        return;
      }
      if (!launch || launch.owner !== owner) {
        throw new Error("Missing saved launch or foreign run owner.");
      }
      return launch;
    },
    result(id: string, load: () => Result | undefined) {
      const file = path.join(runDirectory(base, id), "result.json");
      const result = resultFile(file, () => inventoryResult(load()));
      if (result && result.owner !== owner) {
        throw new Error("Foreign canonical result identity.");
      }
      return result?.telemetry ? { ...result, telemetry: { ...result.telemetry } } : result;
    },
    command(file: string) {
      return command(file, () => readCommandMetadata(file));
    },
    admission(file: string) {
      return admission(file, () => {
        const value = readAdmission(file);
        if (!value) {
          return;
        }
        const { id, action, at, state } = value;
        return { id, action, at, ...(state === undefined ? {} : { state }) };
      });
    },
  };
}

type CommandInput =
  | { readonly action: "run" }
  | { readonly action: "steer"; readonly prompt: string; readonly id?: string | undefined }
  | { readonly action: "stop"; readonly actorToken: string };

function commandFor(launch: Launch, input: CommandInput): Command {
  let id: string;
  if (input.action === "run") {
    id = launch.id;
  } else if (input.action === "steer") {
    id = input.id ?? randomUUID();
  } else {
    id = randomUUID();
  }
  return input.action === "steer"
    ? { id, runId: launch.id, action: "steer", prompt: input.prompt, createdAt: Date.now() }
    : { id, runId: launch.id, ...input, createdAt: Date.now() };
}

function commandFile(base: string, launch: Launch, id: string): string {
  return path.join(conversation(base, launch), "commands", `${id}.json`);
}

export function enqueue(base: string, launch: Launch, input: CommandInput): string {
  const command = commandFor(launch, input);
  write(commandFile(base, launch, command.id), command, true);
  if (input.action === "steer") {
    notifyInventory(base, launch.id);
  }
  return command.id;
}

export async function enqueueInitialRun(
  base: string,
  launch: Launch,
  beforePublish: () => void,
): Promise<void> {
  const command = commandFor(launch, { action: "run" });
  await writeDurableRecord(commandFile(base, launch, command.id), command, {
    exclusive: true,
    beforePublish,
  });
}

export function list(base: string): string[] {
  return runDirectories(base).filter(
    (id) =>
      fs.lstatSync(path.join(base, id, "launch.json"), { throwIfNoEntry: false }) !== undefined,
  );
}

const ADOPTED_LAUNCH_FIELDS = new Set([
  "id",
  "rootId",
  "owner",
  "predecessor",
  "sessionFile",
  "sessionId",
]);

const adoptedLaunchProjection: Projection = (keys) =>
  keys.length === 0 || (keys.length === 1 && ADOPTED_LAUNCH_FIELDS.has(String(keys[0])));

export interface AdoptedJournalIdentity {
  readonly sessionFile: string;
  readonly sessionId: string;
}

function isAdoptedLaunchFields(
  data: Record<string, unknown>,
  rootId: string,
  owner: string,
): data is Record<string, unknown> & {
  predecessor: string;
  sessionFile: string;
  sessionId: string;
} {
  if (data["id"] !== rootId || data["rootId"] !== rootId || data["owner"] !== owner) {
    return false;
  }
  return (
    typeof data["predecessor"] === "string" &&
    data["predecessor"].length > 0 &&
    typeof data["sessionFile"] === "string" &&
    path.isAbsolute(data["sessionFile"]) &&
    path.extname(data["sessionFile"]) === ".jsonl" &&
    typeof data["sessionId"] === "string" &&
    data["sessionId"].length > 0
  );
}

/** Verifies an adopted external `.jsonl` journal via projected `launch.json` + `legacy-<predecessor>.json`. */
export function verifiedAdoptedJournal(
  base: string,
  rootId: string,
  owner: string,
): AdoptedJournalIdentity | undefined {
  let data: Record<string, unknown>;
  try {
    data = readJsonProjection(
      path.join(runDirectory(base, rootId), "launch.json"),
      adoptedLaunchProjection,
    );
  } catch {
    return undefined;
  }
  if (!isAdoptedLaunchFields(data, rootId, owner)) {
    return undefined;
  }
  const legacySuccessor = read(
    path.join(base, `legacy-${safeId(data.predecessor)}.json`),
    successorSchema,
  );
  return legacySuccessor?.id === rootId
    ? { sessionFile: data.sessionFile, sessionId: data.sessionId }
    : undefined;
}

export function runDirectories(base: string): string[] {
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error;
  }
}
