import { imageLinks, Markdown } from "@earendil-works/elanor-markdown/react";
import { FileCard, IconButton, Message, Tooltip } from "@earendil-works/elanor-react";
import { checkValue, type SessionId } from "@earendil-works/pi-roam/v1";
import {
  OpenInFullIcon,
  SmartToyIcon,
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
import type { ReactElement } from "react";
import { description, failed, presentation, refusalReason, words } from "./card-words.ts";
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
          render={press === undefined ? undefined : <button onClick={press} type="button" />}
        >
          {name}
        </FileCard.Title>
        <FileCard.Description>
          {t(forked ? "forked" : "delegated")}
          {readOnly ? ` · ${t("readOnly")}` : ""}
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

function Detail({ call }: { call: ToolCall | NestedCall }) {
  const { t } = useMessages(messages);
  const data = presentation(call);
  if (data.action === "send" && data.status === "failed") {
    const reason = failureText(call, data.intercom) ?? t("failedMessage", data.label ?? "");
    return <div className={styles.error}>{reason}</div>;
  }
  if (failed(call)) {
    const fallback = call.status === "interrupted" ? "interrupted" : "callFailed";
    const error =
      data.status === "uncertain"
        ? t("uncertain")
        : (failureText(call, data.intercom) ?? t(fallback));
    return <div className={styles.error}>{error}</div>;
  }
  if (call.status === "running" || call.status === "pending") {
    return <div className={styles.running}>{t("running")}</div>;
  }
  const body = call.status === "done" ? answer(call) : undefined;
  return body === undefined || body === "" ? null : <div className={styles.copy}>{body}</div>;
}

export const runsCard: ToolCard = {
  describe: (call) => words(call),
  running: (call) => words(call, true),
  summary: (count, place) => ({ message: messages.message("managed", count, place), count }),
  description,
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
  input: () => null,
};

export const delegateCard: ToolCard = { ...runsCard, standalone: true, item: Delegated };

export function CheckpointEntryView({
  entry,
}: EntryRendererProps<Checkpoint>): ReactElement | null {
  const { t } = useMessages(messages);
  if (checkValue(Checkpoint, entry.data) !== undefined) {
    return null;
  }
  return (
    <div className={styles.checkpoint}>
      <div className={styles.name}>{entry.data.label}</div>
      <div className={styles.pause}>{t("paused")}</div>
      <div className={styles.copy}>{entry.data.reason}</div>
    </div>
  );
}

export function ReportEntryView({ entry }: EntryRendererProps<Report>): ReactElement | null {
  const { t } = useMessages(messages);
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
    return <Markdown breaks components={imageLinks} text={body} />;
  };
  return (
    <Message.Text
      className={styles.report}
      showLessLabel={t("showLess")}
      showMoreLabel={t("showMore")}
    >
      {usage !== undefined && usage !== "" ? <div className={styles.usage}>{usage}</div> : null}
      <div className={styles.reportBody}>{content()}</div>
    </Message.Text>
  );
}
