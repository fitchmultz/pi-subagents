import type { Static } from "@earendil-works/pi-schema";
import type { SchemaPrimitives, ToolNamespace } from "./types.ts";

export const SUBAGENTS_PEER_PROTOCOL = "fitchmultz.subagents/v1";
export function roamStringOptions({
  minLength,
  ...rest
}: Parameters<SchemaPrimitives["str"]>[0] = {}): {
  min?: number;
  pattern?: string;
  description?: string;
} {
  return minLength === undefined ? rest : { ...rest, min: minLength };
}
function capabilities({ bool, lit, obj, oneOf, opt, str }: SchemaPrimitives) {
  const identifier = str({ pattern: "^[A-Za-z_][A-Za-z0-9_-]*$" });
  return obj({
    protocol: lit(SUBAGENTS_PEER_PROTOCOL),
    host: oneOf(["coding-agent", "durable", "roam"]),
    toolNames: opt(
      obj({ delegate: opt(identifier), agentRuns: opt(identifier), intercom: opt(identifier) }),
    ),
    namespace: opt(
      obj({ name: identifier, description: str({ minLength: 1 }), instructions: opt(str()) }),
    ),
    direct: opt(bool()),
    mainToolScope: opt(lit("main")),
    locationPolicy: opt(oneOf(["agent-cwd", "inherit-only", "host-adapter"])),
    externalTransport: opt(bool()),
    toolHostOnly: opt(bool()),
  });
}
export const roamNamespace = {
  name: "fitchmultz__subagents__tools",
  description: "Subagent coordination and messaging",
};
function defaultNames(namespace?: string) {
  const prefix = namespace === undefined ? "" : `${namespace}__`;
  return {
    delegate: `${prefix}delegate`,
    agentRuns: `${prefix}agent_runs`,
    intercom: `${prefix}intercom`,
  };
}
export const roamTools = defaultNames(roamNamespace.name);

/** At most one line of the task, bounded by code points, not UTF-16 units. */
export function humanLabel(name?: string, task?: string): string | undefined {
  const explicit = name?.trim() ?? "";
  if (explicit !== "") {
    return explicit.replace(/\s+/gu, " ").toWellFormed();
  }
  const line = task?.trim().split(/[\r\n]/u, 1)[0];
  if (line === undefined || line === "") {
    return;
  }
  const words = line.replace(/\s+/gu, " ").trim().toWellFormed();
  const prefix = Array.from(words.slice(0, 192)).slice(0, 95).join("");
  return prefix.length === words.length ? words : `${prefix.trimEnd()}…`;
}
export type SubagentsPeerCapabilities = Static<ReturnType<typeof capabilities>>;
export type SubagentsToolNames = Required<NonNullable<SubagentsPeerCapabilities["toolNames"]>>;
export type SubagentsCompositionPlan = {
  host: SubagentsPeerCapabilities["host"];
  toolHostOnly: boolean;
  toolNames: SubagentsToolNames;
  namespace?: ToolNamespace;
  direct: boolean;
  mainToolScope?: "main";
  locationPolicy: NonNullable<SubagentsPeerCapabilities["locationPolicy"]>;
  externalTransport: boolean;
};
function normalizeCapabilities(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  const toolNames: unknown = Reflect.get(value, "toolNames");
  if (typeof toolNames !== "object" || toolNames === null || Array.isArray(toolNames)) {
    return value;
  }
  const defined = Object.fromEntries(
    Object.entries(toolNames).filter(([, name]) => name !== undefined),
  );
  return { ...value, toolNames: defined };
}
function assertCapabilities(
  value: unknown,
  schema: SchemaPrimitives,
): asserts value is SubagentsPeerCapabilities {
  const error = schema.checkValue(capabilities(schema), value);
  if (error !== undefined) {
    throw new TypeError(`Invalid subagents capabilities: ${error}`);
  }
}
export function validateSubagentsPeerCapabilities(
  value: unknown,
  schema: SchemaPrimitives,
): SubagentsPeerCapabilities {
  const normalized = normalizeCapabilities(value);
  assertCapabilities(normalized, schema);
  const peer = normalized;
  const names = Object.values(peer.toolNames ?? {});
  if (new Set(names).size !== names.length) {
    throw new TypeError("Duplicate tool names");
  }
  if (peer.host === "roam") {
    if (peer.locationPolicy === "agent-cwd") {
      throw new TypeError("Roam locations require inheritance or a host adapter");
    }
    const namespace = (peer.namespace ?? roamNamespace).name;
    if ([namespace, ...names].some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      throw new TypeError("Roam namespace and tool names must be code-mode identifiers");
    }
    const prefix = `${namespace}__`;
    if (/^(?:pi|earendil|mcp)__/.test(prefix)) {
      throw new TypeError("Reserved Roam namespace");
    }
    if (names.some((name) => !name.startsWith(prefix) || name.length === prefix.length)) {
      throw new TypeError(
        `Roam tool names must use the namespace prefix ${prefix} followed by a tool name`,
      );
    }
  }
  return peer;
}
export function negotiateSubagentsComposition(
  input: SubagentsPeerCapabilities,
  schema: SchemaPrimitives,
): SubagentsCompositionPlan {
  const peer = validateSubagentsPeerCapabilities(input, schema);
  const roam = peer.host === "roam";
  const namespace = peer.namespace ?? (roam ? roamNamespace : undefined);
  const toolNames = {
    ...defaultNames(roam ? namespace?.name : undefined),
    ...Object.fromEntries(Object.entries(peer.toolNames ?? {})),
  };
  if (new Set(Object.values(toolNames)).size !== 3) {
    throw new TypeError("Duplicate tool names");
  }
  return {
    host: peer.host,
    toolHostOnly: peer.toolHostOnly ?? false,
    toolNames,
    ...(namespace === undefined ? {} : { namespace }),
    direct: peer.direct ?? true,
    ...(roam || peer.mainToolScope === "main" ? { mainToolScope: "main" } : {}),
    locationPolicy: peer.locationPolicy ?? (roam ? "inherit-only" : "agent-cwd"),
    externalTransport: peer.externalTransport ?? false,
  };
}
