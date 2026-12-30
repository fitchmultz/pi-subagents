import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./unknown.ts";

/** Synchronous event emitted at extension load to detect tool-only companion hosts. */
export const PI_SUBAGENTS_HOST_CAPABILITIES_EVENT = "pi-subagents:host-capabilities";

export interface SubagentsHostCapabilities {
  readonly toolHost?: boolean;
}

export function queryHostCapabilities(pi: Pick<ExtensionAPI, "events">): SubagentsHostCapabilities {
  let capabilities: SubagentsHostCapabilities | undefined;
  pi.events.emit(PI_SUBAGENTS_HOST_CAPABILITIES_EVENT, {
    reply(value: unknown) {
      if (isRecord(value) && typeof value["toolHost"] === "boolean") {
        capabilities = { toolHost: capabilities?.toolHost === true || value["toolHost"] };
      }
    },
  });
  return capabilities ?? {};
}

export function isToolHostEvent(event: object | undefined): boolean {
  return event !== undefined && Reflect.get(event, "toolHost") === true;
}

export function eventAgentDir(event: object | undefined): string | undefined {
  if (event === undefined) {
    return undefined;
  }
  const value: unknown = Reflect.get(event, "agentDir");
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
