import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompletedJob, ParentEdits } from "./overseer-mutations.ts";
import { watcherCompletions } from "./overseer-watcher-evidence.ts";

// Do not load Git observation on the extension startup path or alter admission
// when a parent has no attached children or the checkout cannot be sampled.
export function registerParentEdits(pi: ExtensionAPI, attached: () => string | undefined): void {
  let edits: ParentEdits | undefined;
  pi.on("session_start", () => {
    edits = undefined;
  });
  pi.on("tool_call", async (event, ctx) => {
    const base = attached();
    if (base === undefined) {
      return;
    }
    const { ParentEdits, mutates } = await import("./overseer-mutations.ts");
    if (!mutates(event.toolName, event.input)) {
      return;
    }
    if (edits?.base !== base) {
      edits = new ParentEdits(base);
    }
    await edits.begin(event, pi, ctx).catch(() => undefined);
  });
  pi.on("tool_result", (event, ctx) => edits?.result(event, ctx).catch(() => undefined));
  onJobCompletion(pi, (ids, ctx) => edits?.completed(ids, ctx).catch(() => undefined));
}

export function onJobCompletion(
  pi: ExtensionAPI,
  complete: (jobs: readonly CompletedJob[], ctx: ExtensionContext) => Promise<void> | undefined,
): void {
  pi.on("message_end", async ({ message }, ctx) => {
    if (message.role === "custom" && message.customType === "background-command-complete") {
      const content =
        typeof message.content === "string"
          ? message.content
          : message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n");
      const jobs = watcherCompletions(message.details, content).map(({ id, status }) => ({
        id,
        succeeded: status === "succeeded",
      }));
      await complete(jobs, ctx);
    }
  });
}
