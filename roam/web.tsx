import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, SmartToyIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { entryRenderer, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { roamTools } from "../src/durable/peer-contract.ts";
import {
  CheckpointEntryView,
  delegateCard,
  intercomCard,
  ReportEntryView,
  runsCard,
} from "./card.tsx";
import { CheckpointEntry, ReportEntry } from "./checkpoint-entry.ts";
import { SUBAGENTS_SWITCHES, SubagentsToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  switchesPage(self, SubagentsToolsKind, {
    title: messages.message("settingsTitle"),
    icon: SmartToyIcon,
    makeRow: CheckRow,
    note: messages.message("settingsNote"),
    hiddenLine: messages.message("settingsHidden"),
    switches: SUBAGENTS_SWITCHES,
    labels: {
      delegate: {
        label: messages.message("switchDelegate"),
        line: messages.message("switchDelegateLine"),
      },
      agent_runs: {
        label: messages.message("switchRuns"),
        line: messages.message("switchRunsLine"),
      },
      intercom: {
        label: messages.message("switchIntercom"),
        line: messages.message("switchIntercomLine"),
      },
    },
  });
  toolCard(self, roamTools.delegate, delegateCard);
  toolCard(self, roamTools.agentRuns, runsCard);
  toolCard(self, roamTools.intercom, intercomCard);
  entryRenderer(self, CheckpointEntry, CheckpointEntryView);
  entryRenderer(self, ReportEntry, ReportEntryView);
});
