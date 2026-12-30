import { githubTags } from "@earendil-works/elanor-markdown/core";
import { imageLinks, Markdown } from "@earendil-works/elanor-markdown/react";
import { FileCard, Heading, IconButton, Message, Tooltip } from "@earendil-works/elanor-react";
import { checkValue, type SessionId, type Translator } from "@earendil-works/pi-roam/v1";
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
import { useCallback, type ReactElement, type ReactNode } from "react";
import { normalizeLine } from "../src/durable/state.ts";
import {
  claimText,
  description,
  failed,
  failure,
  presentation,
  refusalReason,
  words,
} from "./card-words.ts";
import { Report } from "./report-entry.ts";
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

function structuredFailure(call: DescribedCall): string | undefined {
  const sources: readonly unknown[] = [
    call.details,
    parsedJsonObject(call.error),
    parsedJsonObject(call.output),
  ];
  for (const key of ["reason", "error", "guidance"] as const) {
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
    return {
      className: styles.error,
      text: outputPreview(diagnosticMessage(call), true) ?? t("stopped"),
    };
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
  const data = presentation(call);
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
