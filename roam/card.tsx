import { githubTags } from "@earendil-works/elanor-markdown/core";
import { imageLinks, Markdown } from "@earendil-works/elanor-markdown/react";
import { FileCard, Heading, IconButton, Message, Tooltip } from "@earendil-works/elanor-react";
import { checkValue, type SessionId, type Translator } from "@earendil-works/pi-roam/v1";
import {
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
import { description, failed, failure, presentation, refusalReason, words } from "./card-words.ts";
import { Checkpoint, Report } from "./checkpoint-entry.ts";
import { messages } from "./messages.ts";
import styles from "./subagents.module.css";

function ModelName({ session, model }: { session: SessionId; model: string }) {
  const models = useSessionModels(session, "own");
  if (models.kind !== "ready") {
    return null;
  }
  const slash = model.indexOf("/");
  const provider = models.rows.find((row) => row.provider === model.slice(0, slash));
  const name = provider?.models.find((row) => row.model === model.slice(slash + 1))?.name;
  return name === undefined || name === "" ? null : (
    <span className={styles.model} title={name}>
      {" "}
      · {name}
    </span>
  );
}

function Delegated({ call }: { call: ItemCall }) {
  if (call.status !== "done" || call.error !== undefined) {
    return null;
  }
  return <DelegationCard call={call} />;
}

function DelegationCard({ call }: { call: ItemCall }) {
  const { t } = useMessages(messages);
  const { label, conversation, forked, readOnly, model } = presentation(call);
  const name = label ?? t("subagent");
  const open = useOpenConversation();
  const pane = useRegistry(SessionParts)?.some(
    (part) => part.slot === "side" && part.part === SubagentPane.part,
  );
  const press =
    pane === true && conversation !== undefined && open !== undefined
      ? () => open(conversation)
      : undefined;
  const hint = t("open", name);
  return (
    <div className={styles.column}>
      <FileCard.Root className={styles.card} data-subagent-card={name}>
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
          <span className={styles.status}>{t(forked ? "forked" : "delegated")}</span>
          {readOnly ? (
            <span className={styles.flag}>
              {" · "}
              {t("readOnly")}
            </span>
          ) : null}
          {model === undefined ? null : <ModelName model={model} session={call.session} />}
        </FileCard.Description>
        {press === undefined ? null : (
          <FileCard.Actions>
            <Tooltip.Root>
              <Tooltip.Trigger
                render={
                  <IconButton
                    className={styles.open}
                    aria-label={hint}
                    data-subagent-card-open={name}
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
          </FileCard.Actions>
        )}
      </FileCard.Root>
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

function failureText(call: ToolCall | NestedCall, intercom: boolean) {
  const error = "error" in call ? call.error : undefined;
  const diagnostic =
    "diagnostics" in call
      ? call.diagnostics.find((item) => item.severity === "error")?.message
      : undefined;
  return (
    (intercom ? refusalReason(call) : undefined) ??
    outputPreview(error ?? "") ??
    outputPreview(call.output ?? "") ??
    outputPreview(diagnostic ?? "")
  );
}

function diagnosticLine(call: ToolCall | NestedCall): string | undefined {
  if (!("diagnostics" in call)) {
    return;
  }
  const diagnostic =
    call.diagnostics.find((item) => item.severity === "error") ?? call.diagnostics.at(-1);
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
  call: ToolCall | NestedCall,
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

export const delegateCard: ToolCard = { ...runsCard, standalone: true, item: Delegated };

function Details({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className={styles.evidence}>
      <summary className={styles.evidenceTitle}>{label}</summary>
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
}: EntryRendererProps<Checkpoint>): ReactElement | null {
  const { t } = useMessages(messages);
  if (checkValue(Checkpoint, entry.data) !== undefined) {
    return null;
  }
  const { label, reason, model: reviewer } = entry.data;
  return (
    <div className={styles.checkpoint}>
      <div className={styles.name}>{label}</div>
      <div className={styles.pause}>
        {hasText(reviewer) ? `${t("paused")} · ${reviewer}` : t("paused")}
      </div>
      <Message.Text
        className={styles.copy}
        showLessLabel={t("showLess")}
        showMoreLabel={t("showMore")}
      >
        {reason}
      </Message.Text>
      <ReviewDetails data={entry.data} />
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

export function ReportEntryView({ entry }: EntryRendererProps<Report>): ReactElement | null {
  const { t } = useMessages(messages);
  const href = useLinkHref();
  const urlTransform = useCallback(
    (_url: string, _kind: "link" | "image", address: string | null) =>
      address === null ? null : routedAddress(address, href),
    [href],
  );
  const report = checkValue(Report, entry.data) === undefined ? entry.data : undefined;
  const failureWords = useFailureWords(report?.outcome === "failed" ? report.failure : undefined);
  if (report === undefined) {
    return null;
  }
  const { body, outcome, usage } = report;
  const content = () => {
    if (outcome === "failed") {
      return failureWords ?? (body === "" ? t("failed") : body);
    }
    if (body === "") {
      return t(outcome);
    }
    return (
      <div className={styles.reportBody}>
        <Markdown
          allowedTags={githubTags}
          breaks
          components={REPORT_COMPONENTS}
          text={body}
          urlTransform={urlTransform}
        />
      </div>
    );
  };
  return (
    <div className={styles.reportEntry}>
      <Message.Text
        className={styles.report}
        showLessLabel={t("showLess")}
        showMoreLabel={t("showMore")}
      >
        {usage !== undefined && usage !== "" ? <div className={styles.usage}>{usage}</div> : null}
        {content()}
      </Message.Text>
      <ReportLineage data={report} />
    </div>
  );
}
