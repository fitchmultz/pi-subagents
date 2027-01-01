import { githubTags } from "@earendil-works/elanor-markdown/core";
import { imageLinks, Markdown } from "@earendil-works/elanor-markdown/react";
import { FileCard, Heading, IconButton, Tooltip } from "@earendil-works/elanor-react";
import { checkValue, type SessionId } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
  ChevronRightIcon,
  OpenInFullIcon,
  SmartToyIcon,
  useLinkHref,
  useMessages,
  useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import {
  type SessionAgent,
  useFailureWords,
  useSessionAgent,
} from "@earendil-works/pi-roam/v1/web/sessions";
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
import { useCallback, useState, type ReactElement, type ReactNode } from "react";
import { normalizeLine } from "../src/durable/state.ts";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";
import {
  claimText,
  description,
  failed,
  failure,
  presentation,
  refusalReason,
  sendState,
  words,
} from "./card-words.ts";
import { Report } from "./report-entry.ts";
import { messages } from "./messages.ts";
import styles from "./subagents.module.css";

function useCopy() {
  return useMessages(messages).t;
}
type Copy = ReturnType<typeof useCopy>;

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
    <span className={styles["model"]} title={model}>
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
  const t = useCopy();
  const hint = t("open", label);
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <IconButton
            className={styles["open"]}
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

const SUBAGENTS_READ = ["subagents"] as const;
type SubagentRow = SessionAgent<typeof SUBAGENTS_READ>["data"]["subagents"]["rows"][number];

type LiveBadge = {
  readonly status: "delegated" | "forked" | "running" | "done" | "failedBadge" | "stopped";
  readonly tone: Tone;
};

function liveChildStatus(row: SubagentRow | undefined, forked: boolean): LiveBadge {
  if (row === undefined) {
    return { status: forked ? "forked" : "delegated", tone: "neutral" };
  }
  switch (row.run.kind) {
    case "busy":
      return { status: "running", tone: "neutral" };
    case "failed":
      return { status: "failedBadge", tone: "negative" };
    case "stopped":
      return { status: "stopped", tone: "neutral" };
    case "idle":
      return row.lastActivityAt === 0
        ? { status: forked ? "forked" : "delegated", tone: "neutral" }
        : { status: "done", tone: "positive" };
  }
}

function isTerminalBadge(badge: LiveBadge): boolean {
  return badge.status === "done" || badge.status === "failedBadge" || badge.status === "stopped";
}

function DelegationStatusBadge({
  session,
  conversation,
  forked,
}: {
  session: SessionId;
  conversation: ConversationKey;
  forked: boolean;
}) {
  const t = useCopy();
  const hold = useSessionAgent(session, SUBAGENTS_READ);
  const [remembered, setRemembered] = useState<
    { readonly conversation: ConversationKey; readonly badge: LiveBadge } | undefined
  >(undefined);
  const row =
    hold.kind === "ready"
      ? hold.held.data.subagents.rows.find((item) => item.conversation === conversation)
      : undefined;
  const live = row === undefined ? undefined : liveChildStatus(row, forked);
  const saved = remembered?.conversation === conversation ? remembered.badge : undefined;
  if (
    live !== undefined &&
    isTerminalBadge(live) &&
    (saved?.status !== live.status || saved.tone !== live.tone)
  ) {
    setRemembered({ conversation, badge: live });
  }
  const display = live ?? saved ?? { status: forked ? "forked" : "delegated", tone: "neutral" };
  return <Badge tone={display.tone}>{t(display.status)}</Badge>;
}

function DelegationCard({ call }: { call: DescribedCall }) {
  const t = useCopy();
  const data = presentation(call);
  const { label, conversation, forked, readOnly, model } = data;
  const name = label ?? t("subagent");
  const press = useOpenChild(conversation);
  const status = delegationStatus(call, forked);
  const errored = status === "failedBadge";
  const detail = errored ? statusMessage(call, data, t)?.text : undefined;
  const live = call.status === "done" && !errored && conversation !== undefined;
  return (
    <div className={styles["column"]}>
      <FileCard.Root
        className={styles["card"]}
        data-subagent-card={name}
        data-delegation-status={call.status}
      >
        <FileCard.Icon>
          <SmartToyIcon />
        </FileCard.Icon>
        <FileCard.Title
          className={styles["title"]}
          render={
            press === undefined ? undefined : (
              <button aria-label={name} onClick={press} type="button" />
            )
          }
        >
          {name}
        </FileCard.Title>
        <FileCard.Description className={styles["description"]}>
          {live ? (
            <DelegationStatusBadge
              conversation={conversation}
              forked={forked}
              session={call.session}
            />
          ) : (
            <Badge tone={errored ? "negative" : "neutral"}>{t(status)}</Badge>
          )}
          {readOnly ? <span className={styles["flag"]}>{t("readOnly")}</span> : null}
          {model === undefined ? null : <ModelName model={model} session={call.session} />}
        </FileCard.Description>
        {press === undefined ? null : (
          <FileCard.Actions>
            <OpenChild label={name} press={press} />
          </FileCard.Actions>
        )}
      </FileCard.Root>
      {detail === undefined ? null : <div className={styles["failureNotice"]}>{detail}</div>}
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

function outputPreview(
  output: string | undefined,
  plainOnParseFailure = false,
): string | undefined {
  let text = output?.trim() ?? "";
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      text = answerText(JSON.parse(text))?.trim() ?? "";
    } catch {
      // Error text can start with a bracket, but an unfinished JSON receipt is not a message.
      if (!plainOnParseFailure || /^\{\s*(?:"|$)/u.test(text)) {
        return;
      }
    }
  }
  return text === "" ? undefined : text.toWellFormed();
}

function answer(call: ItemCall, action: string) {
  if (action !== "inspect" && action !== "last") {
    return;
  }
  return answerText(call.details) ?? outputPreview(call.output);
}

type DescribedCall = ItemCall & { diagnostics?: ToolCall["diagnostics"] };

function diagnosticMessage(call: DescribedCall): string | undefined {
  const diagnostic =
    call.diagnostics?.find((item) => item.severity === "error") ?? call.diagnostics?.at(-1);
  return diagnostic?.message;
}

function parsedJsonObject(raw: string | undefined): object | undefined {
  if (raw?.trimStart().startsWith("{") !== true) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return;
  }
}

function structuredField(value: unknown, key: "reason" | "error" | "guidance"): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !(key in value)) {
    return;
  }
  const raw: unknown = Reflect.get(value, key);
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed.toWellFormed();
}

function structuredFailure(
  call: DescribedCall,
  keys: readonly ("reason" | "error" | "guidance")[] = ["reason", "error", "guidance"],
): string | undefined {
  const sources: readonly unknown[] = [
    call.details,
    parsedJsonObject(call.error),
    parsedJsonObject(call.output),
  ];
  for (const key of keys) {
    for (const source of sources) {
      const value = structuredField(source, key);
      if (value !== undefined) {
        return value;
      }
    }
  }
  return;
}

function failureText(call: DescribedCall, intercom: boolean) {
  const diagnostic = diagnosticMessage(call);
  return (
    (intercom ? refusalReason(call) : undefined) ??
    structuredFailure(call) ??
    outputPreview(call.error) ??
    outputPreview(call.output) ??
    outputPreview(diagnostic) ??
    outputPreview(call.error, true) ??
    outputPreview(call.output, true) ??
    outputPreview(diagnostic, true)
  );
}

function statusMessage(
  call: DescribedCall,
  data: ReturnType<typeof presentation>,
  t: Copy,
): { className: string | undefined; text: string } | undefined {
  if (call.status === "cancelled") {
    return {
      className: styles["error"],
      text: outputPreview(diagnosticMessage(call), true) ?? t("stopped"),
    };
  }
  if (data.action === "send" && data.status === "failed") {
    return {
      className: styles["error"],
      text: failureText(call, data.intercom) ?? t("failedMessage", data.label ?? ""),
    };
  }
  if (failed(call)) {
    const fallback = call.status === "interrupted" ? "interrupted" : "callFailed";
    return {
      className: styles["error"],
      text: failureText(call, data.intercom) ?? t(fallback),
    };
  }
  if (call.status === "running" || call.status === "pending") {
    return { className: styles["running"], text: t("running") };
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
  return "length" in details && typeof details.length === "number"
    ? t("truncation", details.nextOffset, details.length)
    : t("truncationAt", details.nextOffset);
}

function batchRow(row: Record<string, unknown>, to: string, status: string, t: Copy) {
  const error = status === "failed" || status === "uncertain";
  const text = error
    ? (structuredField(row, "reason") ?? structuredField(row, "error"))
    : answerText(row);
  const cue = truncationCue(row, t);
  const recipient = row["recipient"];
  return (
    <li key={to}>
      <strong>{to}</strong>
      {typeof recipient === "string" && recipient !== "" && recipient !== to ? (
        <div>{t("resolvedRecipient", recipient)}</div>
      ) : null}
      <div className={error ? styles["error"] : undefined}>
        {t("result", "", sendState(status) ?? status)}
      </div>
      {hasText(text) ? <div className={styles["copy"]}>{text}</div> : null}
      {cue === undefined ? null : <div className={styles["truncation"]}>{cue}</div>}
    </li>
  );
}

function batchDetail(details: unknown, t: Copy) {
  if (!isRecord(details) || !isUnknownArray(details["results"])) {
    return;
  }
  let uncertain = false;
  const rows: ReactElement[] = [];
  for (const row of details["results"]) {
    if (isRecord(row) && typeof row["to"] === "string" && typeof row["status"] === "string") {
      uncertain ||= row["status"] === "uncertain";
      rows.push(batchRow(row, row["to"], row["status"], t));
    }
  }
  return rows.length === 0 ? undefined : (
    <>
      {uncertain ? <div className={styles["error"]}>{t("uncertainGuidance")}</div> : null}
      <ul>{rows}</ul>
    </>
  );
}

function lastBatchProgress(details: unknown, t: Copy) {
  if (!isRecord(details) || details["action"] !== "last" || !isRecord(details["progress"])) {
    return;
  }
  const { completed, total, latest } = details["progress"];
  if (typeof completed !== "number" || typeof total !== "number") {
    return;
  }
  const text = answerText(latest);
  const to = isRecord(latest) ? latest["to"] : undefined;
  const recipient = isRecord(latest) ? latest["recipient"] : undefined;
  return (
    <>
      <div className={styles["running"]}>{t("replyReadProgress", completed, total)}</div>
      {typeof to === "string" && hasText(text) ? (
        <div className={styles["copy"]}>
          <strong>{t("replyFrom", to)}</strong>
          {typeof recipient === "string" && recipient !== to ? (
            <div>{t("resolvedRecipient", recipient)}</div>
          ) : null}
          <div>{text}</div>
        </div>
      ) : null}
    </>
  );
}

function intercomDetail(
  call: DescribedCall,
  { action, intercom, status }: ReturnType<typeof presentation>,
  t: Copy,
) {
  if (intercom && action === "last" && call.status === "running") {
    return lastBatchProgress(call.details, t);
  }
  if (
    !intercom ||
    (action !== "send" && action !== "last") ||
    (call.status !== "done" && call.status !== "error")
  ) {
    return;
  }
  const batch = batchDetail(call.details, t);
  if (batch !== undefined || action !== "send" || status !== "uncertain") {
    return batch;
  }
  const reason = structuredFailure(call, ["reason", "error"]);
  return (
    <>
      <div className={styles["error"]}>{t("uncertain")}</div>
      {reason === undefined ? null : <div className={styles["copy"]}>{reason}</div>}
      <div>{t("uncertainGuidance")}</div>
    </>
  );
}

function Detail({ call }: { call: ToolCall | NestedCall }) {
  const t = useCopy();
  const data = presentation(call);
  const delivery = intercomDetail(call, data, t);
  if (delivery !== undefined) {
    return delivery;
  }
  const status = statusMessage(call, data, t);
  if (status !== undefined) {
    return <div className={status.className}>{status.text}</div>;
  }
  const body = call.status === "done" ? answer(call, data.action) : undefined;
  const cue = call.status === "done" ? truncationCue(call.details, t) : undefined;
  if ((body === undefined || body === "") && cue === undefined) {
    return null;
  }
  return (
    <div className={styles["copy"]}>
      {body}
      {cue === undefined ? null : <div className={styles["truncation"]}>{cue}</div>}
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
    const code = args.value["task"] ?? args.value["prompt"];
    return typeof code === "string" ? { code } : null;
  },
  detail: Detail,
  callDetail: Detail,
};

export const intercomCard: ToolCard = {
  ...runsCard,
  summary: (count, place) => ({ message: messages.message("communicated", count, place), count }),
  input: ({ args }) => {
    if (args.kind !== "object") {
      return null;
    }
    if (args.value["action"] === "send") {
      return typeof args.value["message"] === "string" ? { code: args.value["message"] } : null;
    }
    if (args.value["action"] === "claim") {
      const effective = normalizeLine(claimText(args.value));
      return effective === undefined ? null : { code: effective };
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

type Tone = "neutral" | "positive" | "negative";
function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={styles["badge"]} data-tone={tone}>
      {children}
    </span>
  );
}

function Details({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className={styles["evidence"]}>
      <summary className={styles["evidenceTitle"]}>
        <ChevronRightIcon aria-hidden />
        {label}
      </summary>
      <div className={styles["evidenceBody"]}>{children}</div>
    </details>
  );
}

function ChangedFiles({ label, files }: { label: string; files?: readonly string[] | undefined }) {
  if (files === undefined || files.length === 0) {
    return null;
  }
  return (
    <div>
      <div className={styles["evidenceLabel"]}>{label}</div>
      <ul className={styles["evidenceList"]}>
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

type DetailFact = readonly [label: string, value: ReactNode];

function hasLineage({ model, cwd, changedFiles }: Report): boolean {
  return hasText(model) || hasText(cwd) || (changedFiles?.length ?? 0) > 0;
}

function Facts({ rows }: { rows: readonly DetailFact[] }) {
  const present = rows.filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (present.length === 0) {
    return null;
  }
  return (
    <dl className={styles["facts"]}>
      {present.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ReportLineage({ data, session }: { data: Report; session: SessionId }) {
  const t = useCopy();
  if (!hasLineage(data)) {
    return null;
  }
  const { model, cwd, changedFiles } = data;
  return (
    <Details label={t("runDetails")}>
      <Facts
        rows={[
          [t("model"), hasText(model) ? <ModelName model={model} session={session} /> : undefined],
          [t("cwd"), hasText(cwd) ? <code>{cwd}</code> : undefined],
        ]}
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
  const t = useCopy();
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
    return <div className={styles["failureNotice"]}>{hasText(detail) ? detail : fallback}</div>;
  }
  if (body === "") {
    return null;
  }
  return (
    <div className={styles["report"]}>
      <Markdown
        allowedTags={githubTags}
        breaks
        components={REPORT_COMPONENTS}
        text={body}
        urlTransform={urlTransform}
      />
    </div>
  );
}

const REPORT_BADGES = {
  answered: ["positive", "done"],
  failed: ["negative", "failedBadge"],
  stopped: ["neutral", "cancelled"],
} as const;

function ReportSummary({
  label,
  model,
  outcome,
  session,
  usage,
}: {
  label: string;
  model: string | undefined;
  outcome: Report["outcome"];
  session: SessionId;
  usage: string | undefined;
}) {
  const t = useCopy();
  const [tone, status] = REPORT_BADGES[outcome];
  return (
    <>
      <Badge tone={tone}>{t(status)}</Badge>
      <strong className={styles["name"]}>{label}</strong>
      {hasText(model) ? <ModelName model={model} session={session} /> : null}
      {hasText(usage) ? (
        <span className={styles["usage"]} title={usage}>
          {usage.replace(/ tokens?$/u, "").replace(", ", " · ")}
        </span>
      ) : null}
    </>
  );
}

function ReportEntryCard({
  report,
  child,
  session,
}: {
  report: Report;
  child: { readonly conversation: ConversationKey; readonly name: string } | undefined;
  session: SessionId;
}): ReactElement {
  const t = useCopy();
  const open = useOpenChild(child?.conversation);
  const [expanded, setExpanded] = useState(report.outcome === "failed");
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const { outcome, usage, model } = report;
  const label = report.label ?? child?.name ?? t("subagent");
  const expandable = outcome === "failed" || report.body !== "" || hasLineage(report);
  const summary = (
    <ReportSummary label={label} model={model} outcome={outcome} session={session} usage={usage} />
  );
  return (
    <div className={styles["reportEntry"]} data-subagent-entry="report">
      <header className={styles["header"]}>
        {expandable ? (
          <button
            aria-expanded={expanded}
            className={styles["reportToggle"]}
            onClick={toggle}
            type="button"
          >
            <ChevronRightIcon aria-hidden />
            {summary}
          </button>
        ) : (
          <div className={styles["reportSummary"]}>{summary}</div>
        )}
        {open === undefined ? null : <OpenChild label={label} press={open} />}
      </header>
      {expandable && expanded ? (
        <div className={styles["reportBody"]}>
          <ReportText data={report} />
          <ReportLineage data={report} session={session} />
        </div>
      ) : null}
    </div>
  );
}

export function ReportEntryView({
  entry,
  session,
  committed,
}: EntryRendererProps<Report>): ReactElement | null {
  const report = checkValue(Report, entry.data) === undefined ? entry.data : undefined;
  if (report === undefined) {
    return null;
  }
  const author = inputAuthor(committed);
  const child = author?.kind === "subagent" ? author : undefined;
  return <ReportEntryCard child={child} report={report} session={session} />;
}
