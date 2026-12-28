// Roam supplies these modules to Chord. Only the repository's checks use this
// slice of the peer API; the published worker resolves the host's declarations.
declare module "@earendil-works/pi-roam/v1" {
  import type { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
  import type { DurableExtension } from "@fitchmultz/pi-subagents/durable";
  import type { Schema } from "@earendil-works/pi-schema";
  export { bool, lit, obj, opt, union } from "@earendil-works/pi-schema";
  export function int(bounds?: { min?: number }): Schema<number>;
  export function str(options?: { min?: number; pattern?: string }): Schema<string>;
  export function oneOf<const V extends string[]>(...values: V): Schema<V[number]>;
  export function checkValue(shape: Schema, value: unknown): string | undefined;
  export function plugin<const P extends string>(
    name: P,
  ): {
    id: <const S extends string>(short: S) => `${P}.${S}`;
  };
  interface FacetSelf {
    contribute: (registry: typeof HarnessPlugins, value: readonly DurableExtension[]) => void;
  }
  export function defineFacet(setup: (host: object, self: FacetSelf) => void): {
    readonly setup: typeof setup;
  };
}

declare module "@earendil-works/pi-roam/v1/worker" {
  import type { SubagentsDurablePrimitives as Worker } from "@fitchmultz/pi-subagents/durable";
  export const defineDoc: Worker["defineDoc"];
  export const defineExtension: Worker["defineExtension"];
  export const defineSignal: Worker["defineSignal"];
  export const defineTask: Worker["defineTask"];
  export const defineTool: Worker["defineTool"];
  export const configure: Worker["configure"];
  export const section: Worker["section"];
  export const hook: Worker["hook"];
  export const hookTask: Worker["hookTask"];
  export const LiveDoc: Worker["LiveDoc"];
  export const AssistantEntry: Worker["AssistantEntry"];
  export const ToolResultEntry: Worker["ToolResultEntry"];
  export const ToolTask: Worker["ToolTask"];
  export const GenerationTask: Worker["GenerationTask"];
  export const SubmissionSettled: Worker["SubmissionSettled"];
}

declare module "@earendil-works/pi-roam/v1/worker/harness" {
  export const HarnessPlugins: { readonly name: "pi.harness.plugins" };
}
