import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agents from "./agent/index.ts";
import { isChild } from "./agent/host.ts";
import intercom from "./pi-intercom/index.ts";

export default async function extension(pi: ExtensionAPI): Promise<void> {
  if (isChild()) {
    agents(pi);
    intercom(pi);
    return;
  }
  const [{ Observer }, compactCards] = await Promise.all([
    import("./agent/observe.ts"),
    import("./shared/compact-cards.ts"),
  ]);
  agents(pi, { Observer, compactCards });
  intercom(pi, compactCards);
}
