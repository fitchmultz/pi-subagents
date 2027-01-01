import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type DeferredImages = { readonly images: "defer" };
const deferredImages: DeferredImages = { images: "defer" };

// Official Pi's shorter method signatures are compatible and ignore the extra argument.
export function getDeferredEntries(manager: {
  readonly getEntries: (options?: DeferredImages) => SessionEntry[];
}): SessionEntry[] {
  return manager.getEntries(deferredImages);
}

export function getDeferredBranch(manager: {
  readonly getBranch: (fromId?: string, options?: DeferredImages) => SessionEntry[];
}): SessionEntry[] {
  return manager.getBranch(undefined, deferredImages);
}

export function lastAssistantMessage(
  branch: readonly SessionEntry[],
): AssistantMessage | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type === "message" && entry.message.role === "assistant") {
      return entry.message;
    }
  }
  return;
}
