import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface AgentsCommandView {
  readonly show: (args: string, ctx: ExtensionContext) => Promise<void>;
}

export function registerAgentsCommand(
  pi: ExtensionAPI,
  current: () => AgentsCommandView | Promise<AgentsCommandView | undefined> | undefined,
): void {
  pi.registerCommand("agents", {
    description:
      "List this parent's children; /agents <run-id or unique 8+ prefix> watches native activity read-only",
    handler: async (args, ctx) => {
      const observer = await current();
      if (!observer) {
        ctx.ui.notify("/agents is a read-only interactive main-session view.", "info");
        return;
      }
      await observer.show(args, ctx);
    },
  });
}
