import { arr, checkValue, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

const work = { model: opt(str()), changedFiles: opt(arr(str())) };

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
