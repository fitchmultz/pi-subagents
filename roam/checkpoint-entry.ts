import {
  arr,
  checkValue,
  int,
  obj,
  oneOf,
  opt,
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
export const Report = obj({
  body: str(),
  outcome: oneOf("answered", "failed", "stopped"),
  usage: opt(str()),
  failure: opt(obj({ reason: str(), detail: opt(str()) })),
  ...work,
  cwd: opt(str()),
});
export type Report = Static<typeof Report>;
export const ReportEntry = subagentsPlugin.entry<Report>("report");

export function isConversationKey(value: unknown): value is ConversationKey {
  return checkValue(ConversationKey, value) === undefined;
}
