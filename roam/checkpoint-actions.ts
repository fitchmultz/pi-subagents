import { type Context, type FacetHost, forbidden } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
  admitBySessionAccess,
  type ConversationDocToken,
  withChordHost,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { activeCheckpoint, type Group } from "../src/durable/state.ts";
import type { CheckpointRequest, CheckpointRuntime } from "../src/durable/tools.ts";
import { isRecord } from "../src/shared/unknown.ts";
import { CheckpointActions } from "./checkpoint-entry.ts";

type DurableControls = Pick<CheckpointRuntime, "commit" | "conversation" | "snapshot">;
function isDurableControls(value: unknown): value is DurableControls {
  return (
    isRecord(value) &&
    typeof value.commit === "function" &&
    typeof value.conversation === "function" &&
    typeof value.snapshot === "function"
  );
}

export function serveCheckpointActions(
  host: FacetHost,
  group: ConversationDocToken<Group>,
  apply: (request: CheckpointRequest, api: CheckpointRuntime, context: Context) => Promise<void>,
): void {
  host.serve(
    CheckpointActions,
    ({ conversation }, _principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const runtime = self.registry(WorkerRuntime);
      const id = conversationId(conversation);
      self.retryOn(harness);
      const groups = self.follow<OpenHarness, Readonly<Group> | null>(
        harness,
        async (open, observer, context) => {
          return (
            (await open.durable.observeDoc(group, id, observer, context)) ?? {
              value: null,
              detach: () => undefined,
            }
          );
        },
      );
      async function submit(request: CheckpointRequest, context: Context) {
        const open = harness.value;
        if (open === undefined || open.closing) {
          throw forbidden("This Roam session is closed or not ready. Reopen it and try again.");
        }
        // The committed fence is the readiness condition. In particular, Stop
        // must work while a provider is unavailable or an approval is loading.
        // The engine's host boundary uses structural Durable methods and plain numeric IDs.
        const durable: unknown = open.durable;
        if (!isDurableControls(durable)) {
          throw forbidden("Checkpoint controls are not available in this Roam worker.");
        }
        await apply(
          request,
          {
            conversationId: id,
            now: Date.now,
            commit: durable.commit.bind(durable),
            conversation: durable.conversation.bind(durable),
            snapshot: durable.snapshot.bind(durable),
          },
          request.action === "stop" ? context : withChordHost(runtime.value.host, context),
        );
        return null;
      }
      return {
        active: () =>
          self.derive([groups], ([state]) => {
            if (state === null) {
              return [];
            }
            return Object.values(state.children).flatMap(({ latestRunId }) => {
              const run = state.runs[latestRunId];
              const fence = run === undefined ? undefined : activeCheckpoint(state, run);
              return fence === undefined
                ? []
                : [{ runId: fence.runId, checkpointId: fence.checkpointId }];
            });
          }),
        review: ({ runId, checkpointId, prompt }, context) =>
          submit(
            {
              action: "continue",
              runId,
              checkpointId,
              ...(prompt === undefined ? {} : { prompt }),
            },
            context,
          ),
        stopRun: (ids, context) => submit({ action: "stop", ...ids }, context),
      };
    },
    { admit: admitBySessionAccess(CheckpointActions) },
  );
}
