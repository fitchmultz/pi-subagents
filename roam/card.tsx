import { githubTags } from "@earendil-works/elanor-markdown/core";
import { imageLinks, Markdown } from "@earendil-works/elanor-markdown/react";
import {
  Button,
  FileCard,
  Heading,
  IconButton,
  Message,
  TextArea,
  Tooltip,
} from "@earendil-works/elanor-react";
import {
  checkValue,
  type Context,
  reportError,
  type SessionId,
  type Translator,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
  ChevronRightIcon,
  ErrorLine,
  OpenInFullIcon,
  SmartToyIcon,
  useAction,
  useHeld,
  useLinkHref,
  useMessages,
  useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useFailureWords } from "@earendil-works/pi-roam/v1/web/sessions";
import { SubagentPane } from "@earendil-works/pi-roam/v1/web/subagents";
import {
  type EntryRendererProps,
  type ItemCall,
  type NestedCall,
  SessionParts,
  type ToolCard,
  type ToolCall,
  useOpenConversation,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import { description, failed, failure, presentation, refusalReason, words } from "./card-words.ts";
import { Checkpoint, CheckpointActions, Report } from "./checkpoint-entry.ts";
import { messages } from "./messages.ts";
import styles from "./subagents.module.css";

type ModelTable = Extract<
  ReturnType<typeof useSessionModels>,
  { kind: "ready" }
>["rows"][number]["models"];
const modelNames = new WeakMap<ModelTable, ReadonlyMap<string, string>>();

function modelIndex(rows: ModelTable): ReadonlyMap<string, string> {
  let index = modelNames.get(rows);
  if (index === undefined) {
    const names = new Map<string, string>();
    for (const { model, name } of rows) {
      if (name !== "") {
        names.set(model, name);
      }
    }
    modelNames.set(rows, names);
    index = names;
  }
  return index;
}

function ModelName({ session, model }: { session: SessionId; model: string }) {
  const catalog = useSessionModels(session, "own");
  const slash = model.indexOf("/");
  const id = model.slice(slash + 1);
  // The hook rebuilds provider rows per component. Its underlying model
  // tables come from shared Chord state and only change with the catalog.
  const provider =
    catalog.kind === "ready" && slash > 0
      ? catalog.rows.find((row) => row.provider === model.slice(0, slash))
      : undefined;
  const name = provider === undefined ? undefined : modelIndex(provider.models).get(id);
  return (
    <span className={styles.model} title={model}>
      {name ?? id}
    </span>
  );
}

function useOpenChild(conversation: ConversationKey | undefined) {
  const open = useOpenConversation();
  const pane = useRegistry(SessionParts)?.some(
    (part) => part.slot === "side" && part.part === SubagentPane.part,
  );
  return pane === true && conversation !== undefined && open !== undefined
    ? () => open(conversation)
    : undefined;
}

function OpenChild({ label, press }: { label: string; press: () => void }) {
  const { t } = useMessages(messages);
  const hint = t("open", label);
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <IconButton
            className={styles.open}
            aria-label={hint}
            data-subagent-card-open={label}
            hierarchy="tertiary"
            onClick={press}
          >
            <OpenInFullIcon />
          </IconButton>
        }
      />
      <Tooltip.Portal>
        <Tooltip.Positioner>
          <Tooltip.Popup>{hint}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function delegationStatus(call: DescribedCall, forked: boolean) {
  if (call.status === "cancelled") {
    return "cancelled";
  }
  if (failed(call)) {
    return "failedBadge";
  }
  if (call.status === "done") {
    return forked ? "forked" : "delegated";
  }
  return call.status === "running" ? "running" : "pending";
}

function DelegationCard({ call }: { call: DescribedCall }) {
  const { t } = useMessages(messages);
  const data = presentation(call);
  const { label, conversation, forked, readOnly, model } = data;
  const name = label ?? t("subagent");
  const press = useOpenChild(conversation);
  const status = delegationStatus(call, forked);
  const errored = status === "failedBadge";
  const detail = errored ? statusMessage(call, data, t)?.text : undefined;
  return (
    <div className={styles.column}>
      <FileCard.Root
        className={styles.card}
        data-subagent-card={name}
        data-delegation-status={call.status}
      >
        <FileCard.Icon>
          <SmartToyIcon />
        </FileCard.Icon>
        <FileCard.Title
          className={styles.title}
          render={press === undefined ? undefined : <button onClick={press} type="button" />}
        >
          {name}
        </FileCard.Title>
        <FileCard.Description className={styles.description}>
          <Badge tone={errored ? "negative" : "neutral"}>{t(status)}</Badge>
          {readOnly ? <span className={styles.flag}>{t("readOnly")}</span> : null}
          {model === undefined ? null : <ModelName model={model} session={call.session} />}
        </FileCard.Description>
        {press === undefined ? null : (
          <FileCard.Actions>
            <OpenChild label={name} press={press} />
          </FileCard.Actions>
        )}
      </FileCard.Root>
      {detail === undefined ? null : <div className={styles.failureNotice}>{detail}</div>}
    </div>
  );
}

function answerText(value: unknown) {
  if (
    typeof value === "object" &&
    value !== null &&
    "text" in value &&
    typeof value.text === "string"
  ) {
    return value.text;
  }
  return;
}

function outputPreview(output: string): string | undefined {
  let text = output.trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      text = answerText(JSON.parse(text))?.trim() ?? "";
    } catch {
      // A cut or still-streaming result is not a human answer.
      return;
    }
  }
  return text === "" ? undefined : text.toWellFormed();
}

function answer(call: ItemCall) {
  const { action } = presentation(call);
  if (action !== "inspect" && action !== "last") {
    return;
  }
  return answerText(call.details) ?? outputPreview(call.output ?? "");
}

type DescribedCall = ItemCall & { diagnostics?: ToolCall["diagnostics"] };

function failureText(call: DescribedCall, intercom: boolean) {
  const diagnostic = call.diagnostics?.find((item) => item.severity === "error")?.message;
  return (
    (intercom ? refusalReason(call) : undefined) ??
    outputPreview(call.error ?? "") ??
    outputPreview(call.output ?? "") ??
    outputPreview(diagnostic ?? "")
  );
}

function diagnosticLine(call: DescribedCall): string | undefined {
  const diagnostic =
    call.diagnostics?.find((item) => item.severity === "error") ?? call.diagnostics?.at(-1);
  return outputPreview(diagnostic?.message ?? "");
}

type Copy = Translator<{
  stopped: string;
  failedMessage: (name: string) => string;
  uncertain: string;
  callFailed: string;
  interrupted: string;
  running: string;
  truncation: (offset: number, total: number) => string;
}>;
function statusMessage(
  call: DescribedCall,
  data: ReturnType<typeof presentation>,
  t: Copy,
): { className: string | undefined; text: string } | undefined {
  if (call.status === "cancelled") {
    return { className: styles.error, text: diagnosticLine(call) ?? t("stopped") };
  }
  if (data.action === "send" && data.status === "failed") {
    return {
      className: styles.error,
      text: failureText(call, data.intercom) ?? t("failedMessage", data.label ?? ""),
    };
  }
  if (failed(call)) {
    if (data.status === "uncertain") {
      return { className: styles.error, text: t("uncertain") };
    }
    const fallback = call.status === "interrupted" ? "interrupted" : "callFailed";
    return {
      className: styles.error,
      text: failureText(call, data.intercom) ?? t(fallback),
    };
  }
  if (call.status === "running" || call.status === "pending") {
    return { className: styles.running, text: t("running") };
  }
  return;
}
function truncationCue(details: unknown, t: Copy): string | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return;
  }
  if (!("truncated" in details) || details.truncated !== true) {
    return;
  }
  if (!("nextOffset" in details) || typeof details.nextOffset !== "number") {
    return;
  }
  const length = "length" in details && typeof details.length === "number" ? details.length : 0;
  return t("truncation", details.nextOffset, length);
}
function Detail({ call }: { call: ToolCall | NestedCall }) {
  const { t } = useMessages(messages);
  const status = statusMessage(call, presentation(call), t);
  if (status !== undefined) {
    return <div className={status.className}>{status.text}</div>;
  }
  const body = call.status === "done" ? answer(call) : undefined;
  const cue = call.status === "done" ? truncationCue(call.details, t) : undefined;
  if ((body === undefined || body === "") && cue === undefined) {
    return null;
  }
  return (
    <div className={styles.copy}>
      {body}
      {cue === undefined ? null : <div className={styles.truncation}>{cue}</div>}
    </div>
  );
}
export const runsCard: ToolCard = {
  describe: (call) => words(call),
  running: (call) => words(call, true),
  summary: (count, place) => ({ message: messages.message("managed", count, place), count }),
  description,
  failure,
  input: ({ args }) => {
    if (args.kind !== "object") {
      return null;
    }
    const code = args.value.task ?? args.value.prompt;
    return typeof code === "string" ? { code } : null;
  },
  detail: Detail,
  callDetail: Detail,
};

function claimText(value: Record<string, unknown>): string {
  if (typeof value.workingOn === "string") {
    return value.workingOn;
  }
  if (typeof value.message === "string") {
    return value.message;
  }
  return "";
}

export const intercomCard: ToolCard = {
  ...runsCard,
  summary: (count, place) => ({ message: messages.message("communicated", count, place), count }),
  input: ({ args }) => {
    if (args.kind !== "object") {
      return null;
    }
    if (args.value.action === "send") {
      return typeof args.value.message === "string" ? { code: args.value.message } : null;
    }
    if (args.value.action === "claim") {
      const effective = claimText(args.value);
      return effective.trim().length > 0 ? { code: effective } : null;
    }
    return null;
  },
};

// Official Roam uses item on success only and keeps its native step row for
// other states. Fitch Roam honors the opt-in for both direct and nested calls.
export const delegateCard: ToolCard & { readonly itemAllStatuses: true } = {
  ...runsCard,
  standalone: true,
  itemAllStatuses: true,
  item: DelegationCard,
};

type Tone = "neutral" | "positive" | "negative" | "warning";
function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={styles.badge} data-tone={tone}>
      {children}
    </span>
  );
}

function Details({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className={styles.evidence}>
      <summary className={styles.evidenceTitle}>
        <ChevronRightIcon aria-hidden />
        {label}
      </summary>
      <div className={styles.evidenceBody}>{children}</div>
    </details>
  );
}

function ChangedFiles({ label, files }: { label: string; files?: readonly string[] | undefined }) {
  if (files === undefined || files.length === 0) {
    return null;
  }
  return (
    <div>
      <div className={styles.evidenceLabel}>{label}</div>
      <ul className={styles.evidenceList}>
        {[...new Set(files)].map((file) => (
          <li key={file}>
            <code>{file}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

type DetailFact = readonly [label: string, value: string | number | undefined];

function Facts({ rows, code = false }: { rows: readonly DetailFact[]; code?: boolean }) {
  const present = rows.filter(([, value]) => value !== undefined && value !== "");
  if (present.length === 0) {
    return null;
  }
  return (
    <dl className={styles.facts}>
      {present.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{code ? <code>{value}</code> : value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Findings({ label, findings }: { label: string; findings: Checkpoint["findings"] }) {
  if (findings === undefined || findings.length === 0) {
    return null;
  }
  return (
    <div>
      <div className={styles.evidenceLabel}>{label}</div>
      <ul className={styles.evidenceList}>
        {findings.map(({ file, kind, why, excerpt }, index) => (
          <li key={`${index}:${file}:${kind}`}>
            <code>{file}</code>
            <div>{why}</div>
            {excerpt === "" ? null : <pre className={styles.evidenceCode}>{excerpt}</pre>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DiffEvidence({
  label,
  command,
  excerpt,
}: {
  label: string;
  command: Checkpoint["diffCommand"];
  excerpt: Checkpoint["diffExcerpt"];
}) {
  if (!hasText(command) && !hasText(excerpt)) {
    return null;
  }
  return (
    <div>
      <div className={styles.evidenceLabel}>{label}</div>
      {hasText(command) ? (
        <div>
          <code>{command}</code>
        </div>
      ) : null}
      {hasText(excerpt) ? <pre className={styles.evidenceCode}>{excerpt}</pre> : null}
    </div>
  );
}

function ReviewDetails({ data }: { data: Checkpoint }) {
  const { t } = useMessages(messages);
  const {
    changedFiles,
    findings,
    diffCommand,
    diffExcerpt,
    runId,
    checkpointId,
    toolErrorTurns,
    judgeUnavailable,
    overseerNotes,
  } = data;
  const facts: DetailFact[] = [
    [t("reviewer"), data.model],
    [t("childModel"), data.childModel],
    [t("runId"), runId],
    [t("checkpointId"), checkpointId],
    [t("toolErrorTurns"), toolErrorTurns],
    [t("judgeUnavailable"), judgeUnavailable],
  ];
  const notes = [...new Set(overseerNotes)];
  if (
    !facts.some(([, value]) => value !== undefined && value !== "") &&
    ![changedFiles, findings, notes, diffCommand, diffExcerpt].some(
      (value) => (value?.length ?? 0) > 0,
    )
  ) {
    return null;
  }
  return (
    <Details label={t("reviewDetails")}>
      <Facts rows={facts} />
      <ChangedFiles label={t("changedFiles")} files={changedFiles} />
      <Findings label={t("findings")} findings={findings} />
      <DiffEvidence label={t("diff")} command={diffCommand} excerpt={diffExcerpt} />
      {notes.length === 0 ? null : (
        <div>
          <div className={styles.evidenceLabel}>{t("overseerNotes")}</div>
          <ul className={styles.evidenceList}>
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      )}
    </Details>
  );
}

export function CheckpointEntryView({
  entry,
  session,
  conversation,
  committed,
}: EntryRendererProps<Checkpoint>): ReactElement | null {
  const { t } = useMessages(messages);
  if (checkValue(Checkpoint, entry.data) !== undefined) {
    return null;
  }
  const { label, reason, runId, checkpointId } = entry.data;
  return (
    <div className={styles.checkpoint} data-subagent-entry="checkpoint">
      <header className={styles.header}>
        <Badge tone="warning">{t("overseer")}</Badge>
        <strong className={styles.name}>{label}</strong>
      </header>
      <div className={styles.copy}>{reason}</div>
      {committed === undefined || runId === undefined || checkpointId === undefined ? null : (
        <CheckpointControls
          session={session}
          conversation={conversation}
          runId={runId}
          checkpointId={checkpointId}
        />
      )}
      <ReviewDetails data={entry.data} />
    </div>
  );
}

const ACTIVE_CHECKPOINTS = ["active"] as const;
type CheckpointAction = "review" | "stop";
function CheckpointControls({
  session,
  conversation,
  runId,
  checkpointId,
}: {
  session: SessionId;
  conversation: ConversationKey;
  runId: number;
  checkpointId: number;
}) {
  const { t } = useMessages(messages);
  const hold = useHeld(CheckpointActions, { session, conversation }, ACTIVE_CHECKPOINTS);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const reviewing = useAction(held);
  const stopping = useAction(held);
  const [steering, setSteering] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [sent, setSent] = useState(false);
  const [lastAction, setLastAction] = useState<CheckpointAction | undefined>(undefined);
  const form = useId();
  const focusSteer = useRef<(() => void) | undefined>(undefined);
  if (
    held === undefined ||
    !held.data.active.some((row) => row.runId === runId && row.checkpointId === checkpointId) ||
    (held.can.send === undefined && held.can.stop === undefined)
  ) {
    return null;
  }
  const { send: review, stop } = held.can;
  const ids = { runId, checkpointId };
  const reviewingPending = reviewing.pending || sent;
  const stoppingPending = stopping.pending || sent;
  const error = lastAction === "stop" ? stopping.error : reviewing.error;
  function send(which: CheckpointAction, request: (context: Context) => Promise<null>) {
    const action = which === "stop" ? stopping : reviewing;
    setLastAction(which);
    action
      .run(request)
      .then((result) => {
        if (result.kind === "done") {
          setSent(true);
        }
      })
      .catch((problem: unknown) =>
        reportError("Cannot apply a Pi Subagents checkpoint action", problem),
      );
  }
  return (
    <div className={styles.controls}>
      <div className={styles.buttons}>
        {review === undefined ? null : (
          <>
            <Button
              type="button"
              hierarchy="primary"
              semantic="positive"
              density="compact"
              pending={reviewingPending}
              onClick={() => send("review", (ctx) => review.review(ids, ctx))}
            >
              {t("approveCheckpoint")}
            </Button>
            <Button
              ref={(button) => {
                focusSteer.current = button === null ? undefined : () => button.focus();
              }}
              type="button"
              hierarchy="secondary"
              density="compact"
              aria-expanded={steering}
              aria-controls={steering ? form : undefined}
              pending={reviewingPending}
              onClick={() => setSteering(!steering)}
            >
              {t("steerCheckpoint")}
            </Button>
          </>
        )}
        {stop === undefined ? null : (
          <Button
            type="button"
            hierarchy="tertiary"
            semantic="negative"
            density="compact"
            pending={stoppingPending}
            onClick={() => send("stop", (ctx) => stop.stopRun(ids, ctx))}
          >
            {t("stopCheckpoint")}
          </Button>
        )}
      </div>
      {steering && review !== undefined ? (
        <form
          id={form}
          className={styles.steer}
          onSubmit={(event) => {
            event.preventDefault();
            const instruction = prompt.trim();
            if (!reviewingPending && instruction !== "") {
              send("review", (ctx) => review.review({ ...ids, prompt: instruction }, ctx));
            }
          }}
        >
          <TextArea
            aria-label={t("steerInstructions")}
            placeholder={t("steerInstructions")}
            value={prompt}
            onValueChange={setPrompt}
            rows={3}
            autoFocus
          />
          <div className={styles.buttons}>
            <Button
              type="submit"
              hierarchy="primary"
              density="compact"
              pending={reviewingPending}
              disabled={prompt.trim() === ""}
            >
              {t("sendSteer")}
            </Button>
            <Button
              type="button"
              hierarchy="tertiary"
              density="compact"
              onClick={() => {
                setSteering(false);
                focusSteer.current?.();
              }}
            >
              {t("cancelSteer")}
            </Button>
          </div>
        </form>
      ) : null}
      {error === undefined ? null : <ErrorLine text={error} />}
    </div>
  );
}

function ReportLineage({ data: { model, cwd, changedFiles } }: { data: Report }) {
  const { t } = useMessages(messages);
  if (!hasText(model) && !hasText(cwd) && (changedFiles?.length ?? 0) === 0) {
    return null;
  }
  return (
    <Details label={t("runDetails")}>
      <Facts
        rows={[
          [t("model"), model],
          [t("cwd"), cwd],
        ]}
        code
      />
      <ChangedFiles label={t("changedFiles")} files={changedFiles} />
    </Details>
  );
}

const HEADING_LEVEL = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 6 } as const;
const HEADING_SIZE = { 1: 4, 2: 5, 3: 6, 4: 6, 5: 6, 6: 6 } as const;
function ReportHeading({
  depth,
  children,
}: {
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  readonly children?: ReactNode;
}) {
  return (
    <Heading level={HEADING_LEVEL[depth]} size={HEADING_SIZE[depth]} dir="auto">
      {children}
    </Heading>
  );
}
const REPORT_COMPONENTS = { ...imageLinks, heading: ReportHeading };
function currentOrigin(): string | undefined {
  const location: unknown = Reflect.get(globalThis, "location");
  if (typeof location !== "object" || location === null) {
    return;
  }
  const origin: unknown = Reflect.get(location, "origin");
  return typeof origin === "string" ? origin : undefined;
}
function routedAddress(address: string, href: (path: string) => string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return address;
  }
  const origin = currentOrigin();
  if (origin === undefined || url.origin !== origin) {
    return address;
  }
  const path = url.pathname + url.search;
  const under = href(path);
  const linked = `${under}${url.hash}`;
  return linked === `${path}${url.hash}` ? address : linked;
}

function ReportText({ data }: { data: Report }) {
  const { t } = useMessages(messages);
  const href = useLinkHref();
  const urlTransform = useCallback(
    (_url: string, _kind: "link" | "image", address: string | null) =>
      address === null ? null : routedAddress(address, href),
    [href],
  );
  const { body, failure: runFailure, outcome } = data;
  const failureWords = useFailureWords(outcome === "failed" ? runFailure : undefined);
  if (outcome === "failed") {
    const detail = runFailure?.detail;
    const fallback = body === "" ? (failureWords ?? t("failed")) : body;
    return <div className={styles.failureNotice}>{hasText(detail) ? detail : fallback}</div>;
  }
  if (body === "") {
    return null;
  }
  return (
    <Message.Text
      className={styles.report}
      showLessLabel={t("showLess")}
      showMoreLabel={t("showMore")}
    >
      <Markdown
        allowedTags={githubTags}
        breaks
        components={REPORT_COMPONENTS}
        text={body}
        urlTransform={urlTransform}
      />
    </Message.Text>
  );
}

const REPORT_BADGES = {
  answered: ["positive", "done"],
  failed: ["negative", "failedBadge"],
  stopped: ["neutral", "cancelled"],
} as const;

export function ReportEntryView({
  entry,
  session,
  committed,
}: EntryRendererProps<Report>): ReactElement | null {
  const { t } = useMessages(messages);
  const report = checkValue(Report, entry.data) === undefined ? entry.data : undefined;
  const author = inputAuthor(committed);
  const child = author?.kind === "subagent" ? author : undefined;
  const open = useOpenChild(child?.conversation);
  if (report === undefined) {
    return null;
  }
  const { outcome, usage, model } = report;
  const label = report.label ?? child?.name ?? t("subagent");
  const [tone, status] = REPORT_BADGES[outcome];
  return (
    <div className={styles.reportEntry} data-subagent-entry="report">
      <header className={styles.header}>
        <Badge tone={tone}>{t(status)}</Badge>
        <strong className={styles.name}>{label}</strong>
        {hasText(model) ? <ModelName model={model} session={session} /> : null}
        {hasText(usage) ? (
          <span className={styles.usage} title={usage}>
            {usage.replace(/ tokens?$/u, "").replace(", ", " · ")}
          </span>
        ) : null}
        {open === undefined ? null : <OpenChild label={label} press={open} />}
      </header>
      <ReportText data={report} />
      <ReportLineage data={report} />
    </div>
  );
}
