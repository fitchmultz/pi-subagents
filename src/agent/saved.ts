import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  bool,
  compile,
  int,
  lit,
  obj,
  oneOf,
  opt,
  str,
  tuple,
  type Static,
} from "@earendil-works/pi-schema";
import { NativeJournal } from "../shared/native-journal.ts";
import { getDeferredEntries } from "../shared/session-entries.ts";
import { assertValid } from "../shared/schema.ts";
import { isRecord } from "../shared/unknown.ts";
import { thinkingSchema, successorSchema, type Launch, type OverseerLaunch } from "./contracts.ts";
import { assertSpawnCwd, repeatsCwdReset, sameDirectory } from "./cwd.ts";
import { loadSDK, packageRoot, runtimeEntry } from "./host.ts";
import { assertContinuationMode, resolveTargetTrust } from "./launch.ts";
import { assertReasoningChoice } from "./persistent.ts";
import {
  ambiguousRunPrefixError,
  isHexRunPrefix,
  launchAt,
  read,
  runDirectory,
  safeId,
  write,
} from "./storage.ts";

const configuration = obj(
  {
    model: opt(str()),
    thinking: opt(thinkingSchema),
  },
  { open: true },
);
const contractSchema = obj(
  {
    sessionFile: str({ minLength: 1 }),
    nativeSessionId: opt(str()),
    pid: opt(int({ minimum: 1 })),
    effectiveConfiguration: opt(configuration),
    launch: obj(
      {
        model: opt(str()),
        thinking: opt(thinkingSchema),
        cwd: str({ minLength: 1 }),
        context: oneOf(["fresh", "fork"]),
        projectTrusted: opt(bool()),
      },
      { open: true },
    ),
  },
  { open: true },
);
const ownerSchema = obj({ sessionId: str() }, { open: true });
const singleSchema = obj(
  {
    ownerSessionId: str(),
    mode: lit("single"),
    pid: opt(int({ minimum: 1 })),
    children: tuple([
      obj(
        {
          index: lit(0),
          sessionFile: opt(str()),
        },
        { open: true },
      ),
    ]),
  },
  { open: true },
);
const singleValidator = compile(singleSchema);
type Contract = Static<typeof contractSchema>;

function ownedRun(context: ExtensionContext, id: string) {
  const file = context.sessionManager.getSessionFile();
  if (file === undefined) {
    throw new Error("Legacy continuation requires a published native owner.");
  }
  const journal = new NativeJournal(file, "live");
  const [opening] = journal.records;
  const owner = context.sessionManager.getSessionId();
  if (opening === undefined || opening.value.id !== owner) {
    throw new Error("Native owner journal identity changed; nothing was launched.");
  }
  const found = findOwnedRun(journal, id, owner);
  if (found === undefined) {
    throw new Error(
      `Missing saved native owner run; nothing was launched. Requested id: ${JSON.stringify(id)}. Use agent_runs with action: "list" and copy the exact full run UUID (or an unambiguous >=8-char hex prefix).`,
    );
  }
  if (found.data.ownerSessionId !== owner) {
    throw new Error(
      `Foreign legacy run belongs to another session; this session cannot continue it. Requested id: ${JSON.stringify(found.runId)}.`,
    );
  }
  assertValid(singleValidator, found.data);
  return { runId: found.runId, owned: found.data };
}

function subagentRunRecord(
  journal: NativeJournal,
  record: NativeJournal["records"][number],
): { readonly runId: string; readonly data: Record<string, unknown> } | undefined {
  if (record.value.type !== "custom" || record.value.customType !== "subagent-run") {
    return undefined;
  }
  const { data } = journal.body(record);
  if (!isRecord(data) || typeof data.runId !== "string") {
    return undefined;
  }
  return { runId: data.runId, data };
}

function resolvePrefixMatch(
  id: string,
  matches: ReadonlyMap<string, Record<string, unknown>>,
): { readonly runId: string; readonly data: Record<string, unknown> } | undefined {
  if (matches.size === 1) {
    const entry = matches.entries().next().value;
    return entry === undefined ? undefined : { runId: entry[0], data: entry[1] };
  }
  if (matches.size > 1) {
    throw ambiguousRunPrefixError(id, [...matches.keys()]);
  }
  return undefined;
}

function scanSavedRuns(
  journal: NativeJournal,
  id: string,
  owner: string,
): {
  readonly exact: Record<string, unknown> | undefined;
  readonly prefixMatches: Map<string, Record<string, unknown>>;
} {
  let exact: Record<string, unknown> | undefined;
  const prefix = isHexRunPrefix(id) ? id.toLowerCase() : undefined;
  const prefixMatches = new Map<string, Record<string, unknown>>();
  for (const record of journal.records) {
    const entry = subagentRunRecord(journal, record);
    if (entry === undefined) {
      continue;
    }
    if (entry.runId === id) {
      exact = entry.data;
    } else if (
      prefix !== undefined &&
      entry.data.ownerSessionId === owner &&
      entry.runId.toLowerCase().startsWith(prefix)
    ) {
      prefixMatches.set(entry.runId, entry.data);
    }
  }
  return { exact, prefixMatches };
}

function findOwnedRun(
  journal: NativeJournal,
  id: string,
  owner: string,
): { readonly runId: string; readonly data: Record<string, unknown> } | undefined {
  const { exact, prefixMatches } = scanSavedRuns(journal, id, owner);
  return exact !== undefined ? { runId: id, data: exact } : resolvePrefixMatch(id, prefixMatches);
}

function savedEntryRun(
  entry: ReturnType<typeof getDeferredEntries>[number],
): { readonly runId: string; readonly ownerSessionId: unknown } | undefined {
  if (entry.type !== "custom" || entry.customType !== "subagent-run") {
    return undefined;
  }
  if (!isRecord(entry.data) || typeof entry.data.runId !== "string") {
    return undefined;
  }
  return { runId: entry.data.runId, ownerSessionId: entry.data.ownerSessionId };
}

export function matchSavedRunIds(
  context: ExtensionContext | undefined,
  id: string,
): { readonly exact: boolean; readonly matches: readonly string[] } {
  if (context === undefined) {
    return { exact: false, matches: [] };
  }
  const owner = context.sessionManager.getSessionId();
  const prefix = isHexRunPrefix(id) ? id.toLowerCase() : undefined;
  let exact = false;
  const matches = new Set<string>();
  for (const raw of getDeferredEntries(context.sessionManager)) {
    const entry = savedEntryRun(raw);
    if (entry === undefined) {
      continue;
    }
    if (entry.runId === id) {
      exact = true;
    } else if (
      prefix !== undefined &&
      entry.ownerSessionId === owner &&
      entry.runId.toLowerCase().startsWith(prefix)
    ) {
      matches.add(entry.runId);
    }
  }
  return { exact, matches: [...matches] };
}

function requireExited(pid: unknown): void {
  if (pid === undefined) {
    return;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) {
    throw new Error("Legacy process ownership is ambiguous; nothing was launched.");
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return;
    }
    throw error;
  }
  throw new Error("Legacy producer may still be live; refusing a second owner.");
}

function frozenModel(contract: Contract, registry: ExtensionContext["modelRegistry"] | undefined) {
  const { model = contract.launch.model, thinking = contract.launch.thinking } =
    contract.effectiveConfiguration ?? {};
  if (model === undefined || thinking === undefined || model.startsWith("claude-code/")) {
    throw new Error(
      "Missing native model/thinking snapshot or retired backend; nothing was launched.",
    );
  }
  const slash = model.indexOf("/");
  if (slash < 1 || (registry && !registry.find(model.slice(0, slash), model.slice(slash + 1)))) {
    throw new Error("Saved native model is unavailable; no fallback was used.");
  }
  return { provider: model.slice(0, slash), model: model.slice(slash + 1), thinking };
}

function nativeSession(contract: Contract) {
  if (!path.isAbsolute(contract.sessionFile) || path.extname(contract.sessionFile) !== ".jsonl") {
    throw new Error("Legacy continuation requires the exact saved native journal.");
  }
  const journal = new NativeJournal(contract.sessionFile, "live");
  const [opening] = journal.records;
  if (opening === undefined) {
    throw new Error("Not a readable native Pi session.");
  }
  const sessionId = journal.body(opening).id;
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    (contract.nativeSessionId !== undefined && contract.nativeSessionId !== sessionId)
  ) {
    throw new Error("Saved native session identity does not match its contract.");
  }
  return { sessionFile: contract.sessionFile, sessionId };
}

function frozenCwd(contractCwd: string, cwdOverride: string | undefined): string {
  const cwd = cwdOverride ?? contractCwd;
  const label = cwdOverride !== undefined ? "Continuation" : "Frozen legacy";
  if (!path.isAbsolute(cwd)) {
    throw new Error(`${label} working directory must be an absolute path: ${cwd}.`);
  }
  assertSpawnCwd(cwd, label, { continueHint: cwdOverride === undefined });
  return cwd;
}

async function frozenSnapshot(options: {
  readonly source: string;
  readonly context: ExtensionContext;
  readonly owned: Static<typeof singleSchema>;
  readonly agentDir: string;
  readonly sdkRoot: string;
  readonly cwdOverride?: string | undefined;
  readonly persistent?: boolean | undefined;
}) {
  const { source, context, owned, agentDir, sdkRoot, cwdOverride } = options;
  const contract = read(path.join(source, "contracts", "0.json"), contractSchema);
  if (!contract) {
    throw new Error("Missing frozen legacy launch; nothing was launched.");
  }
  const childFile = owned.children[0].sessionFile;
  if (
    fs
      .readdirSync(path.join(source, "contracts"))
      .some((file) => file.endsWith(".json") && file !== "0.json") ||
    (childFile !== undefined && childFile !== contract.sessionFile)
  ) {
    throw new Error("Ambiguous legacy child journal or multistep contract; nothing was launched.");
  }
  const cwd = frozenCwd(contract.launch.cwd, cwdOverride);
  requireExited(owned.pid);
  requireExited(contract.pid);
  // Persistent adoption validates the target project's registry before publication below.
  const model = frozenModel(
    contract,
    options.persistent === true ? undefined : context.modelRegistry,
  );
  const session = nativeSession(contract);
  const cwdChanged = cwdOverride !== undefined && !sameDirectory(cwdOverride, contract.launch.cwd);
  const trusted = cwdChanged
    ? resolveTargetTrust(await loadSDK(sdkRoot), cwd, agentDir, context)
    : contract.launch.projectTrusted === true;
  return {
    ...model,
    ...session,
    cwd,
    context: contract.launch.context,
    trusted,
  };
}

export function adoptedJournal(base: string, launch: Launch): boolean {
  const root = launchAt(base, launch.rootId, launch.owner);
  if (
    root.id !== root.rootId ||
    root.predecessor === undefined ||
    !path.isAbsolute(root.sessionFile) ||
    path.extname(root.sessionFile) !== ".jsonl" ||
    root.sessionFile !== launch.sessionFile ||
    root.sessionId !== launch.sessionId
  ) {
    return false;
  }
  return (
    read(path.join(base, `legacy-${safeId(root.predecessor)}.json`), successorSchema)?.id ===
    root.id
  );
}

function publishSavedRun(base: string, launch: Launch): void {
  const dir = runDirectory(base, launch.id);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    write(path.join(dir, "launch.json"), launch, true);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function savedOverseerFields(
  overseer: OverseerLaunch | undefined,
): Partial<Pick<Launch, "overseer">> {
  return overseer === undefined ? {} : { overseer };
}

function adoptedContinuation(options: {
  readonly base: string;
  readonly mapping: string;
  readonly id: string;
  readonly owner: string;
  readonly cwd?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly thinking?: Launch["thinking"] | undefined;
  readonly persistent?: boolean | undefined;
}): Launch | undefined {
  const { base, mapping, id, owner, cwd, readOnly, thinking } = options;
  const adopted = read(mapping, successorSchema);
  if (!adopted) {
    return undefined;
  }
  const existing = launchAt(base, adopted.id, owner);
  assertReasoningChoice(options, existing.persistent);
  if (options.persistent !== undefined && options.persistent !== (existing.persistent === true)) {
    throw new Error(
      `Legacy run ${id} was already adopted as ${existing.id}; pass persistent on agent_runs({ action: "continue", id: "${existing.id}", prompt, persistent }) instead.`,
    );
  }
  if (cwd !== undefined && !repeatsCwdReset(existing, cwd)) {
    throw new Error(
      `Legacy run ${id} was already adopted as ${existing.id}; pass cwd on agent_runs({ action: "continue", id: "${existing.id}", prompt, cwd }) instead.`,
    );
  }
  if (readOnly !== undefined && readOnly !== (existing.readOnly === true)) {
    throw new Error(
      `Legacy run ${id} was already adopted as ${existing.id}; pass readOnly on agent_runs({ action: "continue", id: "${existing.id}", prompt, readOnly }) instead.`,
    );
  }
  if (thinking !== undefined && thinking !== existing.thinking) {
    throw new Error(
      `Legacy run ${id} was already adopted as ${existing.id}; pass thinking on agent_runs({ action: "continue", id: "${existing.id}", prompt, thinking }) instead.`,
    );
  }
  return existing;
}

function savedContinuationOverrides(options: {
  readonly readOnly?: boolean | undefined;
  readonly thinking?: Launch["thinking"] | undefined;
  readonly persistent?: boolean | undefined;
}): Partial<Pick<Launch, "readOnly" | "thinking" | "persistent">> {
  return {
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.persistent === true ? { persistent: true } : {}),
    ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
  };
}

export async function savedContinuation(options: {
  signal?: AbortSignal | undefined;
  id: string;
  prompt: string;
  cwd?: string | undefined;
  readOnly?: boolean | undefined;
  thinking?: Launch["thinking"] | undefined;
  persistent?: boolean | undefined;
  overseer?: OverseerLaunch | undefined;
  context: ExtensionContext;
  base: string;
  agentDir: string;
}): Promise<{
  launch: Launch;
  kind: "created" | "existing";
  previousThinking?: Launch["thinking"] | undefined;
}> {
  const { id: requestedId, prompt, context, base, agentDir } = options;
  assertReasoningChoice(options);
  safeId(requestedId);
  const owner = context.sessionManager.getSessionId();
  const { runId: id, owned } = ownedRun(context, requestedId);
  safeId(id);
  const source = path.join(agentDir, "sessions", "subagent-runs", id);
  if (read(path.join(source, "question-owner.json"), ownerSchema)?.sessionId !== owner) {
    throw new Error("Missing or foreign legacy owner; nothing was launched.");
  }
  const mapping = path.join(base, `legacy-${id}.json`);
  const adopted = adoptedContinuation({
    base,
    mapping,
    id,
    owner,
    cwd: options.cwd,
    readOnly: options.readOnly,
    thinking: options.thinking,
    persistent: options.persistent,
  });
  if (adopted) {
    return { launch: adopted, kind: "existing" };
  }
  const sdkRoot = packageRoot();
  const snapshot = await frozenSnapshot({
    source,
    context,
    owned,
    agentDir,
    sdkRoot,
    cwdOverride: options.cwd,
    persistent: options.persistent,
  });
  const nextId = randomUUID();
  const launch: Launch = {
    version: 1,
    id: nextId,
    rootId: nextId,
    predecessor: id,
    owner,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    prompt,
    ...savedOverseerFields(options.overseer),
    ...snapshot,
    explicitCwd: options.cwd !== undefined,
    ...savedContinuationOverrides(options),
    createdAt: Date.now(),
  };
  await assertContinuationMode(base, launch, options.signal);
  options.signal?.throwIfAborted();
  publishSavedRun(base, launch);
  try {
    write(mapping, { id: nextId }, true);
  } catch (error) {
    fs.rmSync(runDirectory(base, nextId), { recursive: true });
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
    const winner = read(mapping, successorSchema);
    if (!winner) {
      throw new Error("Legacy continuation claim disappeared; refusing to replay.", {
        cause: error,
      });
    }
    return { launch: launchAt(base, winner.id, owner), kind: "existing" };
  }
  return { launch, kind: "created", previousThinking: snapshot.thinking };
}
