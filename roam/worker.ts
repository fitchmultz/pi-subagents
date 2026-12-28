import {
  bool,
  checkValue,
  defineFacet,
  int,
  lit,
  obj,
  oneOf,
  opt,
  str,
  union,
} from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import * as worker from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { createSubagentsDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { roamStringOptions } from "../src/durable/peer-contract.ts";
import type { SchemaPrimitives } from "../src/durable/types.ts";
import { CheckpointEntry, isConversationKey, ReportEntry } from "./checkpoint-entry.ts";
import { subagentsPlugin } from "./plugin.ts";

// Roam's Chord builders take short bounds and variadic literals. Its `compile`
// compiles store expressions; `checkValue` is the schema validator.
const schema: SchemaPrimitives = {
  bool,
  checkValue,
  lit,
  obj,
  opt,
  union,
  int: (bounds) => int(bounds && { min: bounds.minimum }),
  str: (options) => str(roamStringOptions(options)),
  oneOf: (values) => oneOf(...values),
};

export default defineFacet((_host, self) => {
  self.contribute(HarnessPlugins, [
    createSubagentsDurableExtensionWithPrimitives(worker, schema, {
      host: "roam",
      inputDraft(notice) {
        const { label, text } = notice;
        if (notice.kind === "checkpoint") {
          return inputDraft(
            { kind: "plugin", plugin: subagentsPlugin.name, name: "Overseer" },
            text,
            [],
            { kind: CheckpointEntry.kind, data: { label, reason: notice.reason } },
          );
        }
        const { conversation, outcome, body, failure } = notice;
        if (!isConversationKey(conversation)) {
          throw new Error("Invalid child conversation");
        }
        return inputDraft({ kind: "subagent", conversation, name: label, outcome }, text, [], {
          kind: ReportEntry.kind,
          data: failure === undefined ? { body, outcome } : { body: "", outcome, failure },
        });
      },
    }),
  ]);
});
