import {
  arr,
  checkValue,
  int,
  method,
  nul,
  obj,
  oneOf,
  opt,
  Session,
  SessionId,
  str,
  type Static,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

const work = { model: opt(str()), changedFiles: opt(arr(str())) };
export const Checkpoint = obj({
  label: str(),
  reason: str(),
  ...work,
  childModel: opt(str()),
  findings: opt(arr(obj({ kind: str(), file: str(), excerpt: str(), why: str() }))),
  diffCommand: opt(str()),
  diffExcerpt: opt(str()),
  runId: opt(int({ min: 1 })),
  checkpointId: opt(int({ min: 1 })),
  toolErrorTurns: opt(int({ min: 1 })),
  judgeUnavailable: opt(str()),
  overseerNotes: opt(arr(str())),
});
export type Checkpoint = Static<typeof Checkpoint>;
export const CheckpointEntry = subagentsPlugin.entry<Checkpoint>("checkpoint");
const CheckpointIds = {
  runId: int({ min: 1 }),
  checkpointId: int({ min: 1 }),
};
export const CheckpointActions = subagentsPlugin.remote("checkpoint-actions", {
  version: 1,
  params: { session: SessionId, conversation: ConversationKey },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: { active: arr(obj(CheckpointIds)) },
  methods: {
    review: method(obj({ ...CheckpointIds, prompt: opt(str({ min: 1 })) }), nul()),
    stopRun: method(obj(CheckpointIds), nul()),
  },
  ticks: {
    read: { gives: ["active"] },
    send: { gives: ["review"] },
    stop: { gives: ["stopRun"] },
  },
});

export const Report = obj({
  body: str(),
  outcome: oneOf("answered", "failed", "stopped"),
  usage: opt(str()),
  failure: opt(obj({ reason: str(), detail: opt(str()) })),
  ...work,
  label: opt(str()),
  cwd: opt(str()),
});
export type Report = Static<typeof Report>;
export const ReportEntry = subagentsPlugin.entry<Report>("report");

export function isConversationKey(value: unknown): value is ConversationKey {
  return checkValue(ConversationKey, value) === undefined;
}
