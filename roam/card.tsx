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
import { SubagentPane } from "@earendil-works/pi-roam/v1/web/subagents";
import {
  type EntryRendererProps,
  type ItemCall,
  SessionParts,
  type ToolCard,
  useOpenConversation,
} from "@earendil-works/pi-roam/v1/web/transcript";
import type { ReactElement } from "react";
import { description, presentation, words } from "./card-words.ts";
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
  return name === undefined || name === "" ? null : <span className={styles.model}> · {name}</span>;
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
        <FileCard.Icon className={styles.icon}>
          <SmartToyIcon />
        </FileCard.Icon>
        <FileCard.Title
          className={styles.title}
          render={press === undefined ? undefined : <button onClick={press} type="button" />}
        >
          {name}
        </FileCard.Title>
        <FileCard.Description className={styles.meta}>
          <span>
            {t(forked ? "forked" : "delegated")}
            {readOnly ? ` · ${t("readOnly")}` : ""}
          </span>
          {model === undefined ? null : <ModelName model={model} session={call.session} />}
        </FileCard.Description>
        {press === undefined ? null : (
          <FileCard.Actions className={styles.actions}>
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
  if (text === "") {
    return;
  }
  const prefix = Array.from(text.slice(0, 1024)).slice(0, 512).join("").toWellFormed();
  return prefix.length < text.length ? `${prefix}…` : prefix;
}

function answer(call: ItemCall) {
  const { details, output } = call;
  const text = answerText(details);
  if (text !== undefined || output === undefined || call.status !== "done") {
    return text;
  }
  const { action } = presentation(call);
  return action === "inspect" || action === "last" ? outputPreview(output) : undefined;
}

function Detail({ call }: { call: ItemCall }) {
  const { t } = useMessages(messages);
  const result = description(call);
  const body = answer(call) ?? (result === undefined ? undefined : t.render(result));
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
  if (checkValue(Report, entry.data) !== undefined) {
    return null;
  }
  const { body, outcome } = entry.data;
  return (
    <Message.Text
      className={styles.report}
      showLessLabel={t("showLess")}
      showMoreLabel={t("showMore")}
    >
      {body !== "" ? <Markdown breaks components={imageLinks} text={body} /> : t(outcome)}
    </Message.Text>
  );
}
