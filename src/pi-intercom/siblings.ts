import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { settleWithin } from "./async.ts";
import { BROKER_CONNECT_TIMEOUT_MS } from "./broker/connection.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import { previewText } from "./message-format.ts";
import { applySiblingCue, siblingCue, type SiblingRoster } from "./sibling-roster.ts";
import { sessionBusyState } from "./ui/session-format.ts";

const TYPE = "intercom-siblings";

export function registerSiblings(
  pi: ExtensionAPI,
  lifecycle: IntercomLifecycle,
  connection: IntercomConnection,
): void {
  let last: SiblingRoster | undefined;

  function restore(branch: readonly SessionEntry[]): void {
    last = undefined;
    const compacted = branch.findLastIndex((entry) => entry.type === "compaction");
    for (let index = compacted + 1; index < branch.length; index++) {
      const entry = branch[index];
      if (entry?.type === "custom_message" && entry.customType === TYPE) {
        last = applySiblingCue(last, entry.content);
      }
    }
  }
  lifecycle.registerLeadRestore(restore);
  pi.on("session_compact", () => {
    last = undefined;
  });

  async function snapshot(ctx: ExtensionContext) {
    const generation = lifecycle.generation;
    const content = await settleWithin(async () => {
      // The active socket can still be waiting for the broker to accept registration.
      await connection.prepareProject();
      const client = connection.siblingClient;
      if (!client) {
        return;
      }
      const rows = await client.listSiblings();
      const self = rows.find((row) => row.id === client.sessionId);
      if (self?.parentSessionId === undefined || client !== connection.siblingClient) {
        return;
      }
      const siblings = rows
        .filter(
          (row) =>
            row.id !== self.id &&
            row.parentSessionId === self.parentSessionId &&
            sessionBusyState(row) === "busy",
        )
        .map((row) => ({ to: row.id, name: previewText(row.name), workingOn: row.workingOn }))
        .sort((left, right) => left.to.localeCompare(right.to));
      return siblingCue(last, siblings);
    }, BROKER_CONNECT_TIMEOUT_MS);
    if (typeof content !== "string" || !lifecycle.live(ctx, generation)) {
      return;
    }
    return { customType: TYPE, content, display: false };
  }

  pi.on("before_agent_start", async (_event, ctx) => {
    const message = await snapshot(ctx);
    return message ? { message } : undefined;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "custom" && message.customType === TYPE) {
      last = applySiblingCue(last, message.content);
    }
  });
  pi.on("turn_end", async (event, ctx) => {
    if (event.toolResults.length === 0 && !event.continue && !ctx.hasPendingMessages()) {
      return;
    }
    const message = await snapshot(ctx);
    if (message) {
      last = applySiblingCue(last, message.content);
      return { entries: [...event.entries, { type: "custom_message", ...message }] };
    }
    return;
  });
}
