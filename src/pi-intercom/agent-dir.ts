import { homedir } from "node:os";
import { resolve } from "node:path";
import { eventAgentDir } from "../shared/tool-host.ts";

export function getPiAgentDir(): string {
  const configured = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured === "~") {
    return resolve(homedir());
  }
  if (configured?.startsWith("~/") === true) {
    return resolve(homedir(), `./${configured.slice(2)}`);
  }
  return configured === undefined || configured === ""
    ? resolve(homedir(), ".pi", "agent")
    : resolve(configured);
}

export function resolveAgentDir(ctx?: { readonly cwd: string }, event?: object): string {
  const profile: unknown = ctx === undefined ? undefined : Reflect.get(ctx, "agentDir");
  if (typeof profile === "string" && profile.trim() !== "") {
    return resolve(profile);
  }
  return resolve(eventAgentDir(event) ?? getPiAgentDir());
}
