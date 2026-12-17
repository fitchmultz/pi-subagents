import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type DeferredImages = { readonly images: "defer" };
const deferredImages: DeferredImages = { images: "defer" };

// Official Pi's shorter method signatures are compatible and ignore the extra argument.
export function getDeferredEntry(
  manager: {
    readonly getEntry: (id: string, options?: DeferredImages) => SessionEntry | undefined;
  },
  id: string,
): SessionEntry | undefined {
  return manager.getEntry(id, deferredImages);
}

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
