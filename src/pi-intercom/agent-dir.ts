import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { eventAgentDir } from "../shared/tool-host.ts";

export function getPiAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured === "~") {
    return homedir();
  }
  if (configured?.startsWith("~/") === true) {
    return join(homedir(), configured.slice(2));
  }
  return configured === undefined || configured === ""
    ? join(homedir(), ".pi", "agent")
    : configured;
}

export function resolveAgentDir(ctx?: { readonly cwd: string }, event?: object): string {
  const profile: unknown = ctx === undefined ? undefined : Reflect.get(ctx, "agentDir");
  if (typeof profile === "string" && profile.trim() !== "") {
    return resolve(profile);
  }
  return resolve(eventAgentDir(event) ?? getPiAgentDir());
}
