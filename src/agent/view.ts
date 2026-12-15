import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readOutputPage } from "../shared/output-page.ts";
import { actor, alive, observeAlive, type ActorIdentity } from "./process.ts";
import { localActorAlive } from "./actor-spawn.ts";
import {
  admissionSchema,
  wakeFailureSchema,
  type Escalation,
  type JudgeCheckpoint,
  type Launch,
  type Result,
  type RunTelemetry,
  type Waiting,
} from "./contracts.ts";
import type { RunsInput } from "./tool-schemas.ts";
import {
  conversation,
  latest,
  read,
  readCommandMetadata,
  runDirectory,
  savedLaunch,
} from "./storage.ts";
import { published, reportKey } from "./notifications.ts";
import { exitReceipt, generation } from "./generation.ts";
import { checkpointEvidenceLines, inspectJudgeCheckpoints } from "./overseer-evidence.ts";
import {
  accountingState,
  readCanonicalResult,
  readResult,
  runTelemetry,
  telemetryText,
} from "./usage.ts";
import {
  elapsedTime,
  pauseLabel,
  persistentLabel,
  runAdmission,
  runEscalation,
  runState,
  runStatus,
  runWaiting,
  type RunStatus,
} from "./run-state.ts";

interface Guidance {
  id: string;
  runId: string;
  action: "steer";
  state: "pending" | "accepted" | "stale";
  at: number;
}

export interface ToolReply {
  content: { type: "text"; text: string }[];
  details: unknown;
  structuredContent?: string;
  isError?: boolean;
  inspection?: { id: string; key: string; text: string };
}

interface RunSummary {
  id: string;
  owner: string;
  rootId: string;
  predecessor?: string | undefined;
  name?: string | undefined;
  cwd: string;
  readOnly?: true | undefined;
  model: string;
  thinking?: string;
  persistent?: true;
  elapsed?: string | undefined;
  context: string;
  admission: string;
  status: RunStatus;
  completed: boolean;
  telemetry?: RunTelemetry | undefined;
  result?: Pick<Result, "status" | "endedAt" | "error"> | undefined;
  waiting?: Waiting | undefined;
  escalation?: Escalation | undefined;
  nativeReceipt: string | null;
  process: ReturnType<typeof processView>;
  lastWakeFailure?: { at: number; reason: string } | undefined;
  sessionId: string;
  sessionFile: string;
  outputFile: string;
  guidance: Guidance[];
}

interface RunView extends Omit<RunSummary, "result"> {
  result?: Result | undefined;
  judgeCheckpoints?: JudgeCheckpoint[] | undefined;
  output: ReturnType<typeof readOutputPage> | undefined;
}

type Receipt =
  | {
      readonly receipt: "launch";
      readonly note: string;
      readonly diagnostics?: readonly string[] | undefined;
    }
  | {
      readonly receipt: "continuation" | "existing-successor";
      readonly diagnostics?: readonly string[] | undefined;
    }
  | { readonly receipt: "guidance"; readonly command: string; readonly note: string }
  | { readonly receipt: "checkpoint-approved"; readonly note: string }
  | {
      readonly stopRequest?: string | undefined;
      readonly stopAcknowledged: false;
      readonly note: string;
    };

function toolResult(value: unknown, text: string): ToolReply {
  return { content: [{ type: "text" as const, text }], details: value };
}

function utc(at: number): string {
  return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

function receiptResult(result: Result | undefined) {
  if (result === undefined) {
    return;
  }
  const accounting = accountingState(result);
  return {
    id: result.id,
    owner: result.owner,
    status: result.status,
    endedAt: result.endedAt,
    terminalEntryId: result.terminalEntryId,
    ...(accounting.kind === "pending" || accounting.kind === "unavailable"
      ? { accounting: accounting.kind }
      : {}),
  };
}

type ProcessState = "running" | "idle (warm-resident)" | "stopping" | "exited";

function conversationSettled(
  base: string,
  launch: Launch,
  result: Result | undefined,
  loaded?: ReadonlyMap<string, Launch>,
): boolean {
  let active = launch;
  try {
    active = latest(base, launch, loaded);
  } catch {
    return false;
  }
  if (active.id === launch.id && result !== undefined) {
    return true;
  }
  return fs.existsSync(path.join(runDirectory(base, active.id), "result.json"));
}

function processState(options: {
  readonly base: string;
  readonly launch: Launch;
  readonly result: Result | undefined;
  readonly live: boolean;
  readonly stopping: boolean;
  readonly loaded?: ReadonlyMap<string, Launch> | undefined;
}): ProcessState {
  if (!options.live) {
    return "exited";
  }
  if (options.stopping) {
    return "stopping";
  }
  return conversationSettled(options.base, options.launch, options.result, options.loaded)
    ? "idle (warm-resident)"
    : "running";
}

function observedLive(identity: ActorIdentity, observed?: boolean): boolean {
  return localActorAlive(identity) ?? observed ?? alive(identity);
}
function processView(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    readonly observed?: { identity: ActorIdentity; live: boolean } | undefined;
    readonly loaded?: ReadonlyMap<string, Launch> | undefined;
  } = {},
) {
  const identity = options.observed?.identity ?? actor(base, launch);
  const exit = identity ? exitReceipt(identity.directory, identity) : undefined;
  const live =
    identity !== undefined && exit === undefined && observedLive(identity, options.observed?.live);
  const stopping = live && generation(identity.directory, identity).stopping;
  return {
    live,
    state: processState({ base, launch, result, live, stopping, loaded: options.loaded }),
    exit: exit ?? null,
    exitKnown: exit !== undefined,
  };
}

// Keep room for a useful output page even when diagnostics or checkpoint evidence are huge.
// The same exact prefix is used for the byte cursor, the model, and inspection receipts.
const MAX_BYTES = 50 * 1024;
const MAX_LINES = 2000;

function boundedHeader(header: string): string {
  const lines = header.split("\n", 501);
  const bytes = Buffer.from(lines.slice(0, 500).join("\n"));
  if (lines.length <= 500 && bytes.length <= 16384) {
    return header;
  }
  const prefix = new TextDecoder().decode(bytes.subarray(0, 16384), { stream: true });
  return `${prefix}\n[Metadata shortened; see the saved run files.]`;
}

function outputView(file: string, input: Pick<RunsInput, "offset" | "length">, header: string) {
  if (!fs.existsSync(file)) {
    return;
  }
  // Reserve a separator and the final range line (run IDs are at most 128 ASCII bytes).
  const budget = MAX_BYTES - Buffer.byteLength(header) - 512;
  const length = Math.min(input.length ?? 32768, budget);
  const limits = { offset: input.offset ?? 0, maxLines: MAX_LINES - header.split("\n").length - 2 };
  const page = readOutputPage(file, { ...limits, length });
  // A malformed raw byte can render as a three-byte replacement character.
  return Buffer.byteLength(page.text) <= budget
    ? page
    : readOutputPage(file, { ...limits, length: Math.floor(budget / 3) });
}

function guidanceView(
  base: string,
  rootId: string,
  launches: readonly Launch[],
): Map<string, Guidance[]> {
  const runs = new Map<string, Guidance[]>(launches.map((launch) => [launch.id, []]));
  const directory = runDirectory(base, rootId);
  const dir = path.join(directory, "commands");
  if (!fs.existsSync(dir)) {
    return runs;
  }
  fs.readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .forEach((file) => {
      const command = readCommandMetadata(path.join(dir, file));
      const guidance = command && runs.get(command.runId);
      if (command?.action !== "steer" || !guidance) {
        return;
      }
      const admission = read(
        path.join(directory, "admissions", `${command.id}.json`),
        admissionSchema,
      );
      guidance.push({
        id: command.id,
        runId: command.runId,
        action: command.action,
        state: admission ? (admission.state ?? "accepted") : "pending",
        at: admission?.at ?? command.createdAt,
      });
      guidance.sort((a, b) => b.at - a.at).splice(20);
    });
  return runs;
}

async function inventoryProcess(
  base: string,
  launch: Launch,
  loaded?: ReadonlyMap<string, Launch>,
) {
  const identity = actor(base, launch);
  const observed = identity
    ? { identity, live: (await observeAlive([identity]))[0] === true }
    : undefined;
  return processView(base, launch, undefined, { observed, loaded });
}

function runFacts(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    ctx?: ExtensionContext | undefined;
    process?: ReturnType<typeof processView> | undefined;
  },
) {
  const process = options.process ?? processView(base, launch, result);
  const admission = runAdmission(base, launch);
  const state = runState(result, admission);
  const status = runStatus(base, launch, state, process.live);
  return {
    id: launch.id,
    owner: launch.owner,
    rootId: launch.rootId,
    predecessor: launch.predecessor,
    name: launch.name,
    cwd: launch.cwd,
    ...(launch.readOnly === true ? { readOnly: true as const } : {}),
    model: `${launch.provider}/${launch.model}`,
    ...(launch.persistent === true
      ? {
          persistent: true as const,
          elapsed: elapsedTime(launch.createdAt, status, result),
        }
      : { thinking: launch.thinking }),
    context: launch.context,
    admission,
    status,
    completed: result !== undefined,
    result,
    nativeReceipt: options.ctx ? (published(options.ctx, launch) ?? null) : null,
    process,
    sessionId: launch.sessionId,
    sessionFile: launch.sessionFile,
  };
}

function metadata(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    ctx?: ExtensionContext | undefined;
    guidance: Guidance[];
    process?: ReturnType<typeof processView>;
  },
): Omit<RunView, "output"> {
  const facts = runFacts(base, launch, result, options);
  return {
    ...facts,
    waiting: runWaiting(base, launch, facts.status),
    escalation: runEscalation(base, launch, facts.status),
    lastWakeFailure: read(
      path.join(conversation(base, launch), "wake-failure.json"),
      wakeFailureSchema,
    ),
    outputFile: path.join(runDirectory(base, launch.id), "output.txt"),
    guidance: options.guidance,
  };
}

function conversationRoot(
  base: string,
  rootId: string,
  fallback: Launch,
  byId: ReadonlyMap<string, Launch>,
): Launch {
  const listed = byId.get(rootId);
  if (listed !== undefined) {
    return listed;
  }
  try {
    return savedLaunch(base, rootId, fallback.owner);
  } catch {
    return fallback;
  }
}

interface Unavailable {
  readonly id: string;
  readonly status: "unavailable";
}

type InventoryEntry = Launch | Unavailable;
type InventoryRow = RunSummary | Unavailable;

function unavailable(id: string): Unavailable {
  return { id, status: "unavailable" };
}

async function summaries(
  base: string,
  page: readonly InventoryEntry[],
  ctx: ExtensionContext | undefined,
  loaded: ReadonlyMap<string, Launch>,
): Promise<InventoryRow[]> {
  // Share the command scan and actor observation within each conversation, never across failures.
  const launches = page.filter((entry): entry is Launch => !("status" in entry));
  const conversations = new Map<
    string,
    {
      process: ReturnType<typeof processView>;
      guidance: Map<string, Guidance[]>;
    }
  >();
  for (const [rootId, group] of Map.groupBy(launches, (launch) => launch.rootId)) {
    const first = group[0];
    if (!first) {
      continue;
    }
    try {
      const root = conversationRoot(base, rootId, first, loaded);
      conversations.set(rootId, {
        process: await inventoryProcess(base, root, loaded),
        guidance: guidanceView(base, rootId, group),
      });
    } catch {
      // No trustworthy shared metadata for this conversation.
    }
  }
  return page.map((launch): InventoryRow => {
    if ("status" in launch) {
      return launch;
    }
    const shared = conversations.get(launch.rootId);
    if (!shared) {
      return unavailable(launch.id);
    }
    try {
      const view = metadata(base, launch, readCanonicalResult(base, launch), {
        ctx,
        guidance: shared.guidance.get(launch.id) ?? [],
        process: shared.process,
      });
      return {
        ...view,
        telemetry: runTelemetry(base, launch, view.result),
        name: view.name?.slice(0, 256),
        result: view.result
          ? {
              status: view.result.status,
              endedAt: view.result.endedAt,
              ...(view.result.error !== undefined
                ? { error: view.result.error.slice(0, 2048) }
                : {}),
            }
          : undefined,
      };
    } catch {
      return unavailable(launch.id);
    }
  });
}

export function renderReceipt(
  base: string,
  launch: Launch,
  ctx: ExtensionContext | undefined,
  receipt: Receipt,
): ToolReply {
  const result = readCanonicalResult(base, launch);
  const details = { ...runFacts(base, launch, result, { ctx }), ...receipt };
  const model = { ...details, result: receiptResult(result) };
  return toolResult(details, JSON.stringify(model, null, 2));
}

async function inventoryOrder(
  base: string,
  entries: readonly InventoryEntry[],
): Promise<InventoryEntry[]> {
  const running: Launch[] = [];
  const history: InventoryEntry[] = [];
  const ordered = entries.toSorted(
    (a, b) => ("createdAt" in b ? b.createdAt : 0) - ("createdAt" in a ? a.createdAt : 0),
  );
  for (const launch of ordered) {
    if (
      "status" in launch ||
      fs.existsSync(path.join(runDirectory(base, launch.id), "result.json"))
    ) {
      history.push(launch);
      continue;
    }
    try {
      const { live } = await inventoryProcess(base, launch);
      const status = runStatus(base, launch, { kind: "saved-unadmitted" }, live);
      (status === "running" ? running : history).push(launch);
    } catch {
      history.push(unavailable(launch.id));
    }
  }
  return [...running, ...history];
}

interface Inventory {
  runs: InventoryRow[];
  offset: number;
  nextOffset: number | undefined;
  total: number;
}

function waitingMark({ work }: Waiting): string {
  const more = work.length > 1 ? ` +${work.length - 1} more` : "";
  return `[waiting on ${JSON.stringify(work[0]?.description ?? "")}${more}]`;
}

function inventoryRow(run: InventoryRow): string {
  if (run.status === "unavailable") {
    return `${run.id} unavailable`;
  }
  return [
    run.id,
    run.status,
    run.result ? utc(run.result.endedAt) : "-",
    run.model,
    run.name === undefined ? "(unnamed)" : JSON.stringify(run.name),
    ...(run.persistent === true ? [`[${persistentLabel(run.elapsed)}]`] : []),
    ...(run.telemetry === undefined ? [] : [`[${telemetryText(run.telemetry)}]`]),
    ...(run.readOnly === true ? ["[read-only]"] : []),
    ...(run.waiting ? [waitingMark(run.waiting)] : []),
    ...(run.escalation ? [`[paused: ${pauseLabel(run.escalation)}]`] : []),
    ...(run.lastWakeFailure ? ["[wake failed: inspect]"] : []),
  ].join(" ");
}

function inventoryText({ runs, offset, nextOffset, total }: Inventory): string {
  if (runs.length === 0) {
    return total === 0
      ? "No saved agent runs."
      : `No agent runs at offset ${offset}; ${total} saved.`;
  }
  return [
    `Agent runs ${offset + 1}-${offset + runs.length} of ${total}: running first, then newest first. Columns: id, status, end time (UTC), model, name.`,
    `${nextOffset === undefined ? "" : `Next page: agent_runs list offset=${nextOffset}. `}Every field of one run: agent_runs inspect id=<id>.`,
    ...runs.map(inventoryRow),
  ].join("\n");
}

export async function renderInventory(
  base: string,
  launches: readonly InventoryEntry[],
  ctx: ExtensionContext | undefined,
  input: Pick<RunsInput, "offset">,
): Promise<ToolReply> {
  const offset = input.offset ?? 0;
  const loaded = new Map(
    launches
      .filter((entry): entry is Launch => !("status" in entry))
      .map((launch) => [launch.id, launch]),
  );
  const ordered = await inventoryOrder(base, launches);
  const runs = await summaries(base, ordered.slice(offset, offset + 50), ctx, loaded);
  const details: Inventory = {
    runs,
    offset,
    nextOffset: offset + runs.length < launches.length ? offset + runs.length : undefined,
    total: launches.length,
  };
  return {
    ...toolResult(details, inventoryText(details)),
    structuredContent: JSON.stringify(details, null, 2),
  };
}

function identityText(details: RunView): string {
  const reasoning =
    details.thinking === undefined
      ? persistentLabel(details.elapsed)
      : `thinking ${details.thinking}`;
  return [
    `Name ${details.name === undefined ? "(unnamed)" : JSON.stringify(details.name)}; model ${details.model}; ${reasoning}; context ${details.context}${details.readOnly === true ? "; read-only" : ""}; ${details.result ? `ended ${utc(details.result.endedAt)}` : "no result yet"}.`,
    `Cwd: ${details.cwd}`,
    `Owner ${details.owner}; root run ${details.rootId}; predecessor ${details.predecessor ?? "none"}; native session ${details.sessionId}.`,
  ].join("\n");
}

function receiptText(details: RunView): string {
  return details.nativeReceipt !== null
    ? `Native completion receipt: published (${details.nativeReceipt}); publication does not prove model consumption.`
    : "Native completion receipt: not observed published; queue admission is not publication or model consumption.";
}

function exitText(details: RunView): string {
  const { exit } = details.process;
  return exit
    ? `Process exit observed: code ${exit.code ?? "unknown"}, signal ${exit.signal ?? "none"}. Pid ${exit.pid} at ${utc(exit.at)}.`
    : "Process exit: unknown; run completion does not imply process exit.";
}

function waitingLines(waiting: Waiting | undefined): string[] {
  return waiting === undefined
    ? []
    : [
        `Waiting since ${utc(waiting.since)} on the child's own background work; the run ends when it does, and stop cancels it:`,
        ...waiting.work.map((item) => `  ${item.id}: ${JSON.stringify(item.description)}`),
      ];
}

function escalationLines(escalation: Escalation | undefined): string[] {
  return escalation === undefined
    ? []
    : [
        `Paused on Overseer checkpoint (${pauseLabel(escalation)}) since ${utc(escalation.at)}.`,
        `checkpointId: ${escalation.id}`,
        ...checkpointEvidenceLines(escalation),
        `Changed files: ${escalation.changedFiles.length > 0 ? escalation.changedFiles.join(", ") : "(none)"}`,
      ];
}

function processSummaryText(state: ProcessState): string {
  switch (state) {
    case "running":
      return "process live";
    case "idle (warm-resident)":
      return "idle (warm-resident)";
    case "stopping":
      return "process stopping";
    case "exited":
      return "process not observed live";
  }
}

function inspectionHeader(details: RunView, sectionLines: readonly string[]): string {
  const guidance = details.guidance
    .map((command) => `  ${command.id}: ${command.state} at ${utc(command.at)}`)
    .join("\n");
  return [
    `Agent run ${details.id}: ${details.status}; admission ${details.admission}; ${processSummaryText(details.process.state)}.`,
    ...escalationLines(details.escalation),
    identityText(details),
    ...sectionLines,
    ...waitingLines(details.waiting),
    receiptText(details),
    exitText(details),
    details.lastWakeFailure
      ? `Last wake failure at ${new Date(details.lastWakeFailure.at).toISOString()}: ${details.lastWakeFailure.reason} Retained intercom messages may still arrive after a later wake.`
      : "",
    `Guidance (latest 20):\n${guidance.length > 0 ? guidance : "  none"}`,
    "Guidance states: pending = not yet admitted; accepted = native queue admission, not journal publication or model consumption; stale = rejected, no new work was started (retry the entire prompt as a continuation).",
    details.result?.error ?? "",
    `Native journal: ${details.sessionFile}`,
    `Output file: ${details.outputFile}`,
  ].join("\n");
}

function outputText(id: string, page: RunView["output"], offset = 0): string {
  if (!page) {
    return "";
  }
  if (offset >= page.size || page.offset >= page.size) {
    const range = page.size === 0 ? "empty output" : `valid byte offsets 0-${page.size - 1}`;
    return `\n[Output: ${page.size} bytes; ${range}.]`;
  }
  const more =
    page.nextOffset === undefined
      ? ""
      : `\n[Output bytes ${page.offset}-${page.nextOffset - 1} of ${page.size}; continue with agent_runs inspect id=${id} offset=${page.nextOffset}]`;
  return `\n${page.text}${more}`;
}

export function renderInspection(
  base: string,
  launch: Launch,
  ctx?: ExtensionContext,
  input: Pick<RunsInput, "offset" | "length"> = {},
): ToolReply {
  const view = metadata(base, launch, readResult(base, launch), {
    ctx,
    guidance: guidanceView(base, launch.rootId, [launch]).get(launch.id) ?? [],
  });
  const judge = inspectJudgeCheckpoints(base, launch.id, utc);
  const details: RunView = {
    ...view,
    output: undefined,
    telemetry: runTelemetry(base, launch, view.result),
    ...(judge.checkpoints !== undefined ? { judgeCheckpoints: judge.checkpoints } : {}),
  };
  const lines =
    details.telemetry === undefined
      ? judge.lines
      : [`Usage: ${telemetryText(details.telemetry)}.`, ...judge.lines];
  const header = boundedHeader(inspectionHeader(details, lines));
  const page = outputView(details.outputFile, input, header);
  details.output = page;
  const text = header + outputText(details.id, page, input.offset);
  const key =
    details.nativeReceipt === null ? reportKey(details.result, details.output) : undefined;
  return {
    ...toolResult(details, text),
    ...(key === undefined ? {} : { inspection: { id: launch.id, key, text } }),
    isError: false,
  };
}
