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
      "Watch child activity read-only by name, unique name prefix, run ID or 8+ character ID prefix",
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
