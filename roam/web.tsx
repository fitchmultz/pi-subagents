import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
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
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  toolCard(self, roamTools.delegate, delegateCard);
  toolCard(self, roamTools.agentRuns, runsCard);
  toolCard(self, roamTools.intercom, intercomCard);
  entryRenderer(self, CheckpointEntry, CheckpointEntryView);
  entryRenderer(self, ReportEntry, ReportEntryView);
});
