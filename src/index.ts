import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agents from "./agent/index.ts";
import { isChild } from "./agent/host.ts";
import intercom from "./pi-intercom/index.ts";

export default async function extension(pi: ExtensionAPI): Promise<void> {
  const observer = isChild() ? undefined : (await import("./agent/observe.ts")).Observer;
  agents(pi, observer);
  intercom(pi);
}
