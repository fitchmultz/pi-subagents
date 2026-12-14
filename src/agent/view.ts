import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readOutputPage } from "../shared/output-page.ts";
import { actor, alive, observeAlive } from "./process.ts";
import { actorKey, localActorAlive } from "./actor-spawn.ts";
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
  accountingFields,
  accountingState,
  readCanonicalResult,
  readResult,
  runTelemetry,
  telemetryText,
  withoutContributions,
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
  output: ReturnType<typeof outputView>;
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
  const { telemetry: _telemetry, ...accounting } = accountingFields(accountingState(result));
  return {
    id: result.id,
    owner: result.owner,
    status: result.status,
    endedAt: result.endedAt,
    error: result.error,
    ...(result.changedFiles !== undefined ? { changedFiles: result.changedFiles } : {}),
    ...withoutContributions(accounting),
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

function actorLive(base: string, launch: Launch, observed?: ReadonlyMap<string, boolean>): boolean {
  const identity = actor(base, launch);
  const exit = identity ? exitReceipt(identity.directory, identity) : undefined;
  return (
    identity !== undefined &&
    exit === undefined &&
    (localActorAlive(identity) ?? observed?.get(actorKey(identity)) ?? alive(identity))
  );
}

function processView(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    readonly observed?: ReadonlyMap<string, boolean> | undefined;
    readonly loaded?: ReadonlyMap<string, Launch> | undefined;
  } = {},
) {
  const identity = actor(base, launch);
  const exit = identity ? exitReceipt(identity.directory, identity) : undefined;
  const live =
    identity !== undefined &&
    exit === undefined &&
    (localActorAlive(identity) ?? options.observed?.get(actorKey(identity)) ?? alive(identity));
  const stopping = live && generation(identity.directory, identity).stopping;
  return {
    live,
    state: processState({ base, launch, result, live, stopping, loaded: options.loaded }),
    exit: exit ?? null,
    exitKnown: exit !== undefined,
  };
}

function outputView(file: string, input: Pick<RunsInput, "offset" | "length">) {
  return fs.existsSync(file)
    ? readOutputPage(file, { offset: input.offset ?? 0, length: input.length ?? 32768 })
    : undefined;
}

function guidanceView(base: string, launches: readonly Launch[]): Map<string, Guidance[]> {
  const runs = new Map<string, Guidance[]>(launches.map((launch) => [launch.id, []]));
  for (const rootId of new Set(launches.map((launch) => launch.rootId))) {
    const runIds = new Set(
      launches.filter((launch) => launch.rootId === rootId).map((launch) => launch.id),
    );
    const directory = runDirectory(base, rootId);
    const dir = path.join(directory, "commands");
    if (!fs.existsSync(dir)) {
      continue;
    }
    fs.readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .forEach((file) => {
        const command = readCommandMetadata(path.join(dir, file));
        const guidance = command && runIds.has(command.runId) ? runs.get(command.runId) : undefined;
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
  }
  return runs;
}

async function observeActors(
  base: string,
  launches: readonly Launch[],
): Promise<Map<string, boolean>> {
  const identities = [
    ...new Map(launches.map((launch) => [launch.rootId, actor(base, launch)])).values(),
  ].filter((identity) => identity !== undefined);
  const verdicts = await observeAlive(identities);
  return new Map(
    identities.flatMap((identity, index) => {
      const verdict = verdicts[index];
      return verdict === undefined ? [] : ([[actorKey(identity), verdict]] as const);
    }),
  );
}

function metadata(
  base: string,
  launch: Launch,
  result: Result | undefined,
  options: {
    ctx?: ExtensionContext | undefined;
    guidance: Guidance[];
    observed?: ReadonlyMap<string, boolean>;
    process?: ReturnType<typeof processView> | undefined;
  },
): Omit<RunView, "output"> {
  const directory = runDirectory(base, launch.id);
  const process =
    options.process ?? processView(base, launch, result, { observed: options.observed });
  const outputFile = path.join(directory, "output.txt");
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
    waiting: runWaiting(base, launch, status),
    escalation: runEscalation(base, launch, status),
    nativeReceipt: options.ctx ? (published(options.ctx, launch) ?? null) : null,
    process,
    lastWakeFailure: read(
      path.join(conversation(base, launch), "wake-failure.json"),
      wakeFailureSchema,
    ),
    sessionId: launch.sessionId,
    sessionFile: launch.sessionFile,
    outputFile,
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

function conversationProcesses(
  base: string,
  launches: readonly Launch[],
  observed: ReadonlyMap<string, boolean>,
  loaded: ReadonlyMap<string, Launch>,
): Map<string, ReturnType<typeof processView>> {
  const roots = new Map<string, Launch>();
  for (const launch of launches) {
    if (!roots.has(launch.rootId)) {
      roots.set(launch.rootId, conversationRoot(base, launch.rootId, launch, loaded));
    }
  }
  return new Map(
    [...roots.entries()].map(([rootId, root]) => [
      rootId,
      processView(base, root, undefined, { observed, loaded }),
    ]),
  );
}

async function summaries(
  base: string,
  launches: readonly Launch[],
  ctx: ExtensionContext | undefined,
  loaded: ReadonlyMap<string, Launch>,
): Promise<RunSummary[]> {
  const guidance = guidanceView(base, launches);
  const observed = await observeActors(base, launches);
  const processes = conversationProcesses(base, launches, observed, loaded);
  return launches.map((launch) => {
    const view = metadata(base, launch, readCanonicalResult(base, launch), {
      ctx,
      guidance: guidance.get(launch.id) ?? [],
      observed,
      process: processes.get(launch.rootId),
    });
    return {
      ...view,
      telemetry: runTelemetry(base, launch, view.result),
      name: view.name?.slice(0, 256),
      result: view.result
        ? {
            status: view.result.status,
            endedAt: view.result.endedAt,
            ...(view.result.error !== undefined ? { error: view.result.error.slice(0, 2048) } : {}),
          }
        : undefined,
    };
  });
}

function projection(
  base: string,
  launch: Launch,
  ctx?: ExtensionContext,
  input: Pick<RunsInput, "offset" | "length"> = {},
): RunView {
  const view = metadata(base, launch, readResult(base, launch), {
    ctx,
    guidance: guidanceView(base, [launch]).get(launch.id) ?? [],
  });
  return {
    ...view,
    output: outputView(view.outputFile, input),
  };
}

export function renderReceipt(
  base: string,
  launch: Launch,
  ctx: ExtensionContext | undefined,
  receipt: Receipt,
): ToolReply {
  const details = { ...projection(base, launch, ctx), ...receipt };
  const model = { ...details, result: receiptResult(details.result) };
  return toolResult(details, JSON.stringify(model, null, 2));
}

async function inventoryOrder(base: string, launches: readonly Launch[]): Promise<Launch[]> {
  const unsettled = launches.filter(
    (launch) => !fs.existsSync(path.join(runDirectory(base, launch.id), "result.json")),
  );
  const observed = await observeActors(base, unsettled);
  const running = new Set(
    unsettled
      .filter(
        (launch) =>
          runStatus(
            base,
            launch,
            { kind: "saved-unadmitted" },
            actorLive(base, launch, observed),
          ) === "running",
      )
      .map((launch) => launch.id),
  );
  const newest = launches.toSorted((a, b) => b.createdAt - a.createdAt);
  return [
    ...newest.filter((launch) => running.has(launch.id)),
    ...newest.filter((launch) => !running.has(launch.id)),
  ];
}

interface Inventory {
  runs: RunSummary[];
  offset: number;
  nextOffset: number | undefined;
  total: number;
}

function waitingMark({ work }: Waiting): string {
  const more = work.length > 1 ? ` +${work.length - 1} more` : "";
  return `[waiting on ${JSON.stringify(work[0]?.description ?? "")}${more}]`;
}

function inventoryRow(run: RunSummary): string {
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
  launches: readonly Launch[],
  ctx: ExtensionContext | undefined,
  input: Pick<RunsInput, "offset">,
): Promise<ToolReply> {
  const offset = input.offset ?? 0;
  const loaded = new Map(launches.map((launch) => [launch.id, launch]));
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
        `Paused on overseer checkpoint (${pauseLabel(escalation)}) since ${utc(escalation.at)}.`,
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

function resultText(details: RunView, sectionLines: readonly string[]): string {
  const page = details.output;
  const suffix =
    page?.nextOffset !== undefined
      ? `\n[Output continues: agent_runs inspect id=${details.id} offset=${page.nextOffset}; ${page.size} bytes total.]`
      : "";
  const guidance = details.guidance
    .map((command) => `  ${command.id}: ${command.state} at ${utc(command.at)}`)
    .join("\n");
  return [
    `Agent run ${details.id}: ${details.status}; admission ${details.admission}; ${processSummaryText(details.process.state)}.`,
    identityText(details),
    ...sectionLines,
    ...waitingLines(details.waiting),
    ...escalationLines(details.escalation),
    receiptText(details),
    exitText(details),
    details.lastWakeFailure
      ? `Last wake failure at ${new Date(details.lastWakeFailure.at).toISOString()}: ${details.lastWakeFailure.reason} Retained intercom messages may still arrive after a later wake.`
      : "",
    `Guidance (latest 20):\n${guidance.length > 0 ? guidance : "  none"}`,
    "Guidance states: pending = not yet admitted; accepted = native queue admission, not journal publication or model consumption; stale = rejected, no new work was started (retry the entire prompt as a continuation).",
    details.result?.error ?? "",
    `${page?.text ?? ""}${suffix}`,
    `Native journal: ${details.sessionFile}`,
    `Output file: ${details.outputFile}`,
  ].join("\n");
}

export function renderInspection(
  base: string,
  launch: Launch,
  ctx?: ExtensionContext,
  input: Pick<RunsInput, "offset" | "length"> = {},
): ToolReply {
  const view = projection(base, launch, ctx, input);
  const judge = inspectJudgeCheckpoints(base, launch.id, utc);
  const details: RunView = {
    ...view,
    telemetry: runTelemetry(base, launch, view.result),
    ...(judge.checkpoints !== undefined ? { judgeCheckpoints: judge.checkpoints } : {}),
  };
  const lines =
    details.telemetry === undefined
      ? judge.lines
      : [`Usage: ${telemetryText(details.telemetry)}.`, ...judge.lines];
  const text = resultText(details, lines);
  const key =
    details.nativeReceipt === null ? reportKey(details.result, details.output) : undefined;
  return {
    ...toolResult(details, text),
    ...(key === undefined ? {} : { inspection: { id: launch.id, key, text } }),
    isError: details.result?.status === "failed",
  };
}
