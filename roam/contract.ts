import { type IdOf, str } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { subagentsPlugin } from "./plugin.ts";

export const SUBAGENTS_TOOLS_NAME = "Pi Subagents";
export const SUBAGENTS_SWITCHES = ["delegate", "agent_runs", "intercom"] as const;

export const SubagentsToolsKind = subagentsPlugin.thing(
  "tools",
  toolSwitches(SUBAGENTS_SWITCHES, SUBAGENTS_TOOLS_NAME),
);

export type SubagentsToolsId = IdOf<typeof SubagentsToolsKind>;
export const SubagentsToolsId = str<SubagentsToolsId>();
