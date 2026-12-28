import { createSubagentsDurableExtension, isHost } from "./core.ts";
export type { DurableModule } from "./core.ts";
import type { DurableExtension, SubagentsDurableOptions } from "./types.ts";
export { createSubagentsDurableExtension };
export * from "./peer-contract.ts";
export type * from "./types.ts";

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
