import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeLine, previewText } from "../pi-intercom/message-format.ts";
import { formatCompactUsd } from "../durable/usage-format.ts";
import { readOutputPage } from "../shared/output-page.ts";
import { activitySummary, readRunActivity } from "./activity.ts";
import {
  inspectProcess,
  processObserver,
  processView,
  type ProcessObserver,
  type ProcessView,
} from "./view-process.ts";
import {
  wakeFailureSchema,
  type Launch,
  type Result,
  type RunActivity,
  type RunTelemetry,
  type Waiting,
} from "./contracts.ts";
import type { RunsInput } from "./tool-schemas.ts";
import { INSPECT_MAX_BYTES } from "./tool-help.ts";
import {
  conversation,
  type InventoryReader,
  missing,
  read,
  readAdmission,
  readCommandMetadata,
  runDirectory,
  safeId,
} from "./storage.ts";
import { published } from "./notifications.ts";
import { readCompletionReceipts } from "./receipts.ts";
import { branchReports, safePrefix, type BranchReports } from "./reports.ts";
import {
  accountingState,
  readCanonicalResult,
  readResult,
  runTelemetry,
  telemetryText,
} from "./usage.ts";
import {
  elapsedTime,
  persistentLabel,
  runAdmission,
  runState,
  runStatus,
  runWaiting,
  waitingLabel,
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
  forkEntryId?: string;
  admission: string;
  status: RunStatus;
  completed: boolean;
  handled?: boolean;
  telemetry?: RunTelemetry | undefined;
  result?: Pick<Result, "status" | "endedAt" | "error"> | undefined;
  waiting?: Waiting | undefined;
  nativeReceipt: string | null;
  process: ProcessView;
  lastWakeFailure?: { at: number; reason: string } | undefined;
  sessionId: string;
  sessionFile: string;
  outputFile: string;
  guidance: Guidance[];
}

interface RunView extends Omit<RunSummary, "result"> {
  result?: Result | undefined;
  activity?: RunActivity | undefined;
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
  | {
      readonly receipt: "guidance";
      readonly command: string;
      readonly note: string;
    }
  | {
      readonly stopRequest?: string | undefined;
      readonly stopAcknowledged: false;
      readonly note: string;
    };

export function toolResult(value: unknown, text: string): ToolReply {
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

const processSummary = {
  running: "process live",
  "idle (warm-resident)": "idle (warm-resident)",
  stopping: "process stopping",
  exited: "process not observed live",
} satisfies Record<ProcessView["state"], string>;

// Keep room for a useful output page even when diagnostics are large.
// The same exact prefix is used for the byte cursor and the model.
const MAX_LINES = 2000;
type InspectRange = Pick<RunsInput, "offset" | "endOffset" | "length">;

function boundedHeader(header: string): string {
  const lines = header.split("\n", 501);
  const bytes = Buffer.from(lines.slice(0, 500).join("\n"));
  if (lines.length <= 500 && bytes.length <= 16384) {
    return header;
  }
  const prefix = new TextDecoder().decode(bytes.subarray(0, 16384), { stream: true });
  return `${prefix}\n[Metadata shortened; see the saved run files.]`;
}

function outputView(file: string, input: InspectRange, header: string) {
  // Reserve a separator and the final range line (run IDs are at most 128 ASCII bytes).
  const budget = INSPECT_MAX_BYTES - Buffer.byteLength(header) - 512;
  const length = Math.min(input.length ?? 32768, budget);
  const limits = {
    offset: input.offset ?? 0,
    endOffset: input.endOffset,
    maxLines: MAX_LINES - header.split("\n").length - 2,
  };
  const page = readOutputPage(file, { ...limits, length });
  // A malformed raw byte can render as a three-byte replacement character.
  return Buffer.byteLength(page.text) <= budget
    ? page
    : readOutputPage(file, { ...limits, length: Math.floor(budget / 3) });
}

function readCommandNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error;
  }
}

function readOptionalCommand(
  reader: Pick<InventoryReader, "command">,
  file: string,
): ReturnType<InventoryReader["command"]> {
  try {
    return reader.command(file);
  } catch {
    return undefined;
  }
}

function readOptionalAdmission(
  reader: Pick<InventoryReader, "admission">,
  file: string,
): ReturnType<InventoryReader["admission"]> {
  try {
    return reader.admission(file);
  } catch {
    return undefined;
  }
}

function guidanceView(
  base: string,
  rootId: string,
  launches: readonly Launch[],
  reader: Pick<InventoryReader, "command" | "admission" | "commandNames"> = {
    command: readCommandMetadata,
    admission: readAdmission,
    commandNames: readCommandNames,
  },
): Map<string, Guidance[]> {
  const runs = new Map<string, Guidance[]>(launches.map((launch) => [launch.id, []]));
  const directory = runDirectory(base, rootId);
  const dir = path.join(directory, "commands");
  for (const file of reader.commandNames(dir)) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const command = readOptionalCommand(reader, path.join(dir, file));
    const guidance = command && runs.get(command.runId);
    if (command?.action !== "steer" || !guidance) {
      continue;
    }
    let commandId: string;
    try {
      commandId = safeId(command.id);
    } catch {
      continue;
    }
    const admission = readOptionalAdmission(
      reader,
      path.join(directory, "admissions", `${commandId}.json`),
    );
    guidance.push({
      id: commandId,
      runId: command.runId,
      action: command.action,
      state: admission ? (admission.state ?? "accepted") : "pending",
      at: admission?.at ?? command.createdAt,
    });
  }
  for (const guidance of runs.values()) {
    guidance.sort((a, b) => b.at - a.at).splice(20);
  }
  return runs;
}

function runFacts(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    nativeReceipt?: string | undefined;
    reader?: InventoryReader | undefined;
    process?: ProcessView | undefined;
  },
) {
  const process = options.process ?? processView(base, launch, result);
  const admission = runAdmission(base, launch, options.reader?.admission);
  const state = runState(result, admission);
  const status = runStatus(base, launch, state, { live: process.live, reader: options.reader });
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
    ...(typeof launch.forkParentEntryId === "string"
      ? { forkEntryId: launch.forkParentEntryId }
      : {}),
    admission,
    status,
    completed: result !== undefined,
    result,
    nativeReceipt: options.nativeReceipt ?? null,
    process,
    sessionId: launch.sessionId,
    sessionFile: launch.sessionFile,
  };
}

function readOptionalWakeFailure(
  base: string,
  launch: Launch,
  actorToken: string | undefined,
  load: InventoryReader["metadata"] = read,
): { at: number; reason: string } | undefined {
  const dir = conversation(base, launch);
  try {
    const direct = load(path.join(dir, "wake-failure.json"), wakeFailureSchema);
    if (direct !== undefined) {
      return direct;
    }
  } catch {
    // Fall through to check a token-scoped wake failure.
  }
  if (actorToken === undefined) {
    return undefined;
  }
  try {
    return load(path.join(dir, `wake-failure-${safeId(actorToken)}.json`), wakeFailureSchema);
  } catch {
    return undefined;
  }
}

function metadata(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    nativeReceipt?: string | undefined;
    reader?: InventoryReader | undefined;
    guidance: Guidance[];
    process?: ProcessView;
    actorToken?: string | undefined;
  },
): Omit<RunView, "output"> {
  const facts = runFacts(base, launch, result, options);
  return {
    ...facts,
    waiting: runWaiting(base, launch, facts.status, options.reader?.metadata),
    lastWakeFailure: readOptionalWakeFailure(
      base,
      launch,
      options.actorToken,
      options.reader?.metadata,
    ),
    outputFile: path.join(runDirectory(base, launch.id), "output.txt"),
    guidance: options.guidance,
  };
}

interface Unavailable {
  readonly id: string;
  readonly status: "unavailable";
}

type InventoryEntry = Launch | Unavailable;
type InventoryRow = RunSummary | Unavailable;

interface InventoryPublication {
  readonly owner: string;
  readonly receipts: ReadonlyMap<string, string | undefined>;
}

function unavailable(id: string): Unavailable {
  return { id, status: "unavailable" };
}

function ownerReports(ctx: ExtensionContext, owner: string): BranchReports | undefined {
  try {
    if (ctx.sessionManager.getSessionId() === owner) {
      return branchReports(ctx.sessionManager);
    }
  } catch {
    // Review is unknown; the saved run and publication receipt are still usable.
  }
  return;
}

function reviewField(reports: BranchReports | undefined, id: string): { handled?: boolean } {
  return reports?.has(id) === true ? { handled: reports.get(id) === undefined } : {};
}

function reviewMarker(handled: boolean | undefined): string {
  return handled === false ? " [unhandled]" : "";
}

async function summaries(
  base: string,
  page: readonly InventoryEntry[],
  ctx: ExtensionContext | undefined,
  options: { observer: ProcessObserver; reader?: InventoryReader | undefined },
): Promise<{ runs: InventoryRow[]; publication: InventoryPublication | undefined }> {
  // Share the command scan and actor observation within each conversation, never across failures.
  const launches = page.filter((entry): entry is Launch => !("status" in entry));
  await options.observer.prefetch(launches);
  const conversations = new Map<
    string,
    {
      process: ProcessView;
      guidance: Map<string, Guidance[]>;
    }
  >();
  for (const [rootId, group] of Map.groupBy(launches, (launch) => launch.rootId)) {
    const first = group[0];
    if (!first) {
      continue;
    }
    try {
      conversations.set(rootId, {
        process: await options.observer.observe(first),
        guidance: guidanceView(base, rootId, group, options.reader),
      });
    } catch {
      // No trustworthy shared metadata for this conversation.
    }
  }
  const owner = launches[0]?.owner;
  let publication: InventoryPublication | undefined;
  let reports: BranchReports | undefined;
  if (ctx && owner !== undefined && ctx.sessionManager.getSessionId() === owner) {
    try {
      const receipts = readCompletionReceipts(ctx.sessionManager, owner);
      if (receipts !== undefined) {
        publication = { owner, receipts };
      }
    } catch {
      // Publication is unknown; the run files still determine each row's status.
    }
    if (
      launches.some(
        (launch) => launch.owner === owner && publication?.receipts.has(launch.id) === true,
      )
    ) {
      reports = ownerReports(ctx, owner);
    }
  }
  const loadMetadata = options.reader?.metadata;
  const runs = page.map((launch): InventoryRow => {
    if ("status" in launch) {
      return launch;
    }
    const shared = conversations.get(launch.rootId);
    if (!shared) {
      return unavailable(launch.id);
    }
    try {
      const receipts = publication?.owner === launch.owner ? publication.receipts : undefined;
      const load = () => readCanonicalResult(base, launch);
      const result = options.reader ? options.reader.result(launch.id, load) : load();
      const view = metadata(base, launch, result, {
        nativeReceipt: receipts?.get(launch.id),
        reader: options.reader,
        guidance: shared.guidance.get(launch.id) ?? [],
        process: shared.process,
        actorToken: options.observer.token(launch),
      });
      return {
        ...view,
        ...(receipts?.has(launch.id) === true ? reviewField(reports, launch.id) : {}),
        telemetry: runTelemetry(base, launch, view.result, loadMetadata),
        name: view.name === undefined ? undefined : safePrefix(view.name, 256),
        result: view.result
          ? {
              status: view.result.status,
              endedAt: view.result.endedAt,
              ...(view.result.error !== undefined
                ? { error: safePrefix(view.result.error, 2048) }
                : {}),
            }
          : undefined,
      };
    } catch {
      return unavailable(launch.id);
    }
  });
  return { runs, publication };
}

export function renderReceipt(
  base: string,
  launch: Launch,
  ctx: ExtensionContext | undefined,
  receipt: Receipt,
): ToolReply {
  const result = readCanonicalResult(base, launch);
  const facts = runFacts(base, launch, result, { nativeReceipt: ctx && published(ctx, launch) });
  const {
    owner: _owner,
    cwd: _cwd,
    sessionFile: _file,
    completed: _completed,
    rootId,
    context,
    nativeReceipt,
    ...fields
  } = facts;
  const model = {
    ...fields,
    rootId: rootId === launch.id ? undefined : rootId,
    context: context === "fresh" ? undefined : context,
    nativeReceipt: nativeReceipt ?? undefined,
    result: receiptResult(result),
    ...receipt,
    note: receiptNote(receipt),
  };
  return toolResult({ ...facts, ...receipt }, JSON.stringify(model));
}

function receiptNote(receipt: Receipt): string | undefined {
  if ("stopAcknowledged" in receipt) {
    return receipt.stopRequest === undefined ? receipt.note : "Stop requested; exit unconfirmed.";
  }
  switch (receipt.receipt) {
    case "launch":
      return "Completion arrives automatically.";
    case "guidance":
      return "Queued; consumption unconfirmed.";
    case "continuation":
    case "existing-successor":
      return;
  }
}

async function inventoryOrder(
  base: string,
  entries: readonly InventoryEntry[],
  observer: ProcessObserver,
  reader?: InventoryReader,
): Promise<InventoryEntry[]> {
  const running: Launch[] = [];
  const history: InventoryEntry[] = [];
  const ordered = entries.toSorted(
    (a, b) => ("createdAt" in b ? b.createdAt : 0) - ("createdAt" in a ? a.createdAt : 0),
  );
  const withoutResult: Launch[] = [];
  const hasResult = new Set<string>();
  for (const launch of ordered) {
    if ("status" in launch) {
      continue;
    }
    if (fs.existsSync(path.join(runDirectory(base, launch.id), "result.json"))) {
      hasResult.add(launch.id);
    } else {
      withoutResult.push(launch);
    }
  }
  await observer.prefetch(withoutResult);
  for (const launch of ordered) {
    if ("status" in launch || hasResult.has(launch.id)) {
      history.push(launch);
      continue;
    }
    try {
      const { live } = await observer.observe(launch);
      const status = runStatus(base, launch, { kind: "saved-unadmitted" }, { live, reader });
      (status === "running" ? running : history).push(launch);
    } catch {
      history.push(unavailable(launch.id));
    }
  }
  return [...running, ...history];
}

const PAGE_ROWS = 50;

interface Inventory {
  runs: InventoryRow[];
  offset: number;
  nextOffset: number | undefined;
  total: number;
}

function compactUsage(telemetry: RunTelemetry | undefined): string {
  if (!telemetry) {
    return "";
  }
  const { turns, compactions, costUsd } = telemetry;
  const compacted = compactions === 0 ? "" : ` ${compactions}c`;
  const formatted = formatCompactUsd(costUsd);
  const cost = formatted === "" ? "$0.00" : formatted;
  return `${turns}t${compacted} ${cost}`;
}

function inventoryRow(
  run: InventoryRow,
  models: ReadonlyMap<string, string>,
  endTime: string,
  allReadOnly: boolean,
  publication: InventoryPublication | undefined,
): string {
  if (run.status === "unavailable") {
    return `${run.id} unavailable`;
  }
  const pending =
    run.result !== undefined &&
    publication?.owner === run.owner &&
    !publication.receipts.has(run.id);
  return [
    run.id,
    `${run.status}${pending ? " [delivery pending]" : reviewMarker(run.handled)}`,
    endTime,
    models.get(run.model),
    run.name === undefined ? "" : JSON.stringify(run.name),
    run.persistent === true ? `[${persistentLabel(run.elapsed)}]` : "",
    compactUsage(run.telemetry),
    !allReadOnly && run.readOnly === true ? "[read-only]" : "",
    run.waiting ? `[${waitingLabel(run.waiting)}]` : "",
    run.lastWakeFailure ? "[wake failed: inspect]" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function inventoryText(
  { runs, offset, nextOffset, total }: Inventory,
  publication: InventoryPublication | undefined,
): string {
  if (runs.length === 0) {
    return total === 0
      ? "No saved agent runs."
      : `No agent runs at offset ${offset}; ${total} saved.`;
  }
  const rows = runs.filter((run): run is RunSummary => run.status !== "unavailable");
  const allReadOnly =
    rows.length > 1 && rows.length === runs.length && rows.every((row) => row.readOnly === true);
  let day: string | undefined;
  const names = [...new Set(rows.map((run) => run.model))];
  const models = new Map(names.map((name, i) => [name, names.length === 1 ? "" : `M${i + 1}`]));
  const legend = [...models]
    .map(([name, alias]) => (alias === "" ? name : `${alias}=${name}`))
    .join("; ");
  return [
    `Runs ${offset + 1}-${offset + runs.length}/${total}: running first, newest first; ended UTC; t=turns c=compactions`,
    allReadOnly ? `${legend}; all [read-only]` : legend,
    ...runs.map((run) => {
      const end = run.status === "unavailable" || !run.result ? "" : utc(run.result.endedAt);
      const date = end.slice(0, 10);
      const heading = date !== "" && date !== day ? `${date}\n` : "";
      if (date !== "") {
        day = date;
      }
      return heading + inventoryRow(run, models, end.slice(11, 16), allReadOnly, publication);
    }),
    nextOffset === undefined ? "" : `Next: agent_runs list offset=${nextOffset}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function renderUnhandled(reports: BranchReports, offset: number): ToolReply {
  const outstanding = [...reports.values()].filter((report) => report !== undefined);
  const total = outstanding.length;
  const runs = outstanding.slice(offset, offset + PAGE_ROWS);
  const nextOffset = offset + runs.length < total ? offset + runs.length : undefined;
  const details = { runs, offset, nextOffset, total };
  const lines = [`Unhandled child reports: ${total}`];
  if (runs.length === 0 && total > 0) {
    lines.push(`No unhandled child reports at offset ${offset}; ${total} outstanding.`);
    lines.push("Next: agent_runs unhandled offset=0");
  } else {
    for (const { id, name, status } of runs) {
      lines.push(`${id} ${status}${name === undefined ? "" : ` ${JSON.stringify(name)}`}`);
    }
    if (nextOffset !== undefined) {
      lines.push(`Next: agent_runs unhandled offset=${nextOffset}`);
    }
  }
  return { ...toolResult(details, lines.join("\n")), structuredContent: JSON.stringify(details) };
}

export async function renderInventory(
  base: string,
  launches: readonly InventoryEntry[],
  ctx: ExtensionContext | undefined,
  input: Pick<RunsInput, "offset"> & { reader?: InventoryReader },
): Promise<ToolReply> {
  const offset = input.offset ?? 0;
  const loaded = new Map(
    launches
      .filter((entry): entry is Launch => !("status" in entry))
      .map((launch) => [launch.id, launch]),
  );
  const observer = processObserver(base, loaded, input.reader);
  const ordered = await inventoryOrder(base, launches, observer, input.reader);
  const { runs, publication } = await summaries(
    base,
    ordered.slice(offset, offset + PAGE_ROWS),
    ctx,
    { observer, reader: input.reader },
  );
  const details: Inventory = {
    runs,
    offset,
    nextOffset: offset + runs.length < launches.length ? offset + runs.length : undefined,
    total: launches.length,
  };
  return {
    ...toolResult(details, inventoryText(details, publication)),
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

function activityText({ activity, waiting }: RunView): string {
  return activity && !waiting ? `Activity: ${activitySummary(activity)}.` : "";
}

function inspectionHeader(details: RunView, hasOutput: boolean, launchFile: string): string {
  const guidance = details.guidance
    .map((command) => `  ${command.id}: ${command.state} at ${utc(command.at)}`)
    .join("\n");
  const error = details.result?.error;
  return [
    `Agent run ${details.id}: ${details.status}; admission ${details.admission}; ${processSummary[details.process.state]}.${reviewMarker(details.handled)}`,
    details.status === "interrupted" &&
      "Interrupted: the child exited before saving a result. Check actual work and the native journal before continuing; nothing is replayed automatically.",
    identityText(details),
    `Native journal: ${details.sessionFile}`,
    (details.result !== undefined || hasOutput) && `Output file: ${details.outputFile}`,
    (details.admission !== "admitted" || details.result === undefined) &&
      `Launch file: ${launchFile}`,
    details.telemetry === undefined ? "" : `Usage: ${telemetryText(details.telemetry)}.`,
    activityText(details),
    ...waitingLines(details.waiting),
    receiptText(details),
    exitText(details),
    guidance.length > 0 && `Guidance (latest 20):\n${guidance}`,
    guidance.length > 0 &&
      "Guidance states: pending = not yet admitted; accepted = native queue admission, not journal publication or model consumption; stale = rejected, no new work was started (retry the entire prompt as a continuation).",
    error !== undefined && error.length > 0 ? `Error: ${normalizeLine(error) ?? ""}` : "",
    details.lastWakeFailure
      ? `Last wake failure at ${new Date(details.lastWakeFailure.at).toISOString()}: ${normalizeLine(details.lastWakeFailure.reason) ?? ""} Retained intercom messages may still arrive after a later wake.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function outputText(id: string, page: RunView["output"], endOffset?: number): string {
  if (!page) {
    return "";
  }
  if (page.offset >= page.size) {
    const range = page.size === 0 ? "empty output" : `valid byte offsets 0-${page.size - 1}`;
    return `\n[Output: ${page.size} bytes; ${range}.]`;
  }
  const bound = endOffset !== undefined && endOffset < page.size ? ` endOffset=${endOffset}` : "";
  if (page.nextOffset !== undefined && page.nextOffset <= page.offset) {
    return `\n[Output: 0 bytes at offset ${page.offset} of ${page.size}; continue with agent_runs inspect id=${id} offset=${page.nextOffset}${bound}]`;
  }
  const more =
    page.nextOffset === undefined
      ? ""
      : `\n[Output bytes ${page.offset}-${page.nextOffset - 1} of ${page.size}; continue with agent_runs inspect id=${id} offset=${page.nextOffset}${bound}]`;
  return `\n${page.text}${more}`;
}

function inspectionMetadata(
  base: string,
  launch: Launch,
  ctx: ExtensionContext | undefined,
  scanCompletions?: () => void,
) {
  const result = readResult(base, launch);
  const { process, actorToken } = inspectProcess(base, launch, result);
  // A live run with no result cannot have a completion to publish. The native
  // coordinator already watches siblings, so inspecting it needn't rescan them.
  if (!ctx || result !== undefined || !process.live) {
    scanCompletions?.();
  }
  const nativeReceipt = ctx && published(ctx, launch);
  return {
    ...metadata(base, launch, result, {
      process,
      actorToken,
      nativeReceipt,
      guidance: guidanceView(base, launch.rootId, [launch]).get(launch.id) ?? [],
    }),
    ...(ctx && nativeReceipt !== undefined
      ? reviewField(ownerReports(ctx, launch.owner), launch.id)
      : {}),
  };
}

function continuationHeader({ id, name, handled, output, outputFile }: RunView): string {
  const title = previewText(name, 256);
  const label = `Agent run ${id}${title === undefined ? "" : ` (${title})`}${reviewMarker(handled)}`;
  if (!output || output.text === "") {
    return `${label} · ${outputFile}`;
  }
  const end = output.nextOffset ?? output.endOffset ?? output.size;
  return `${label} · bytes ${output.offset}-${end - 1} of ${output.size} · ${outputFile}`;
}

export function renderInspection(
  base: string,
  launch: Launch,
  ctx?: ExtensionContext,
  input: InspectRange & { scanCompletions?: () => void } = {},
): ToolReply {
  const view = inspectionMetadata(base, launch, ctx, input.scanCompletions);
  const details: RunView = {
    ...view,
    output: undefined,
    telemetry: runTelemetry(base, launch, view.result),
    activity: readRunActivity(base, launch, view.status),
  };
  const hasOutput = fs.existsSync(details.outputFile);
  const launchFile = path.join(runDirectory(base, details.id), "launch.json");
  const continuation = hasOutput && (input.offset ?? 0) > 0;
  const header = boundedHeader(
    continuation ? continuationHeader(details) : inspectionHeader(details, hasOutput, launchFile),
  );
  details.output = hasOutput ? outputView(details.outputFile, input, header) : undefined;
  const text =
    (continuation ? continuationHeader(details) : header) +
    outputText(details.id, details.output, input.endOffset);
  return { ...toolResult(details, text), isError: false };
}
