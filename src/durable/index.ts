import * as builders from "@earendil-works/pi-schema";
import {
  createSubagentsDurableExtensionWithPrimitives,
  isHost,
  type DurableModule,
} from "./core.ts";
import {
  negotiateSubagentsComposition as negotiate,
  validateSubagentsPeerCapabilities as validate,
  type SubagentsPeerCapabilities,
  type SubagentsCompositionPlan,
} from "./peer-contract.ts";
import type { DurableExtension, SchemaPrimitives, SubagentsDurableOptions } from "./types.ts";

export type { DurableModule } from "./core.ts";
export { SUBAGENTS_PEER_PROTOCOL } from "./peer-contract.ts";
export type * from "./peer-contract.ts";
export type * from "./types.ts";

const schema: SchemaPrimitives = {
  ...builders,
  checkValue(shape, value) {
    const result = builders.compile(shape).validate(value);
    if (result.ok) {
      return;
    }
    return result.errors.length === 0
      ? "protocol mismatch"
      : result.errors
          .map((error) => `${error.path === "" ? "/" : error.path}: ${error.message}`)
          .join("; ");
  },
};

export function createSubagentsDurableExtension<H extends DurableModule>(
  p: H,
  options?: SubagentsDurableOptions,
): ReturnType<H["defineExtension"]> {
  return createSubagentsDurableExtensionWithPrimitives(p, schema, options);
}

export function validateSubagentsPeerCapabilities(value: unknown): SubagentsPeerCapabilities {
  return validate(value, schema);
}

export function negotiateSubagentsComposition(
  input: SubagentsPeerCapabilities,
): SubagentsCompositionPlan {
  return negotiate(input, schema);
}

const DURABLE_PACKAGE = "@earendil-works/pi-durable";
/** Standalone Durable only. Roam must inject its worker namespace into the factory. */
export function loadSubagentsDurableExtension(
  options?: Omit<SubagentsDurableOptions, "host"> & { host?: "durable" },
): Promise<DurableExtension>;
export async function loadSubagentsDurableExtension(
  options: SubagentsDurableOptions = {},
): Promise<DurableExtension> {
  if (options.host === "roam") {
    throw new Error("Roam must inject its worker namespace via createSubagentsDurableExtension");
  }
  const host: unknown = await import(DURABLE_PACKAGE);
  if (!isHost(host)) {
    throw new TypeError("Expected a Pi Durable host");
  }
  return createSubagentsDurableExtension(host, options);
}
