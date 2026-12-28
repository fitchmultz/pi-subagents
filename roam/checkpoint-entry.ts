import { checkValue, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

export const Checkpoint = obj({ label: str(), reason: str() });
export type Checkpoint = Static<typeof Checkpoint>;
export const CheckpointEntry = subagentsPlugin.entry<Checkpoint>("checkpoint");
export const Report = obj({
  body: str(),
  outcome: oneOf("answered", "failed", "stopped"),
  usage: opt(str()),
  failure: opt(obj({ reason: str(), detail: opt(str()) })),
});
export type Report = Static<typeof Report>;
export const ReportEntry = subagentsPlugin.entry<Report>("report");

export function isConversationKey(value: unknown): value is ConversationKey {
  return checkValue(ConversationKey, value) === undefined;
}
