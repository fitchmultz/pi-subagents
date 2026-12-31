import { homedir } from "node:os";
import { resolve } from "node:path";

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

function agentDir(source: object | undefined): string | undefined {
  if (source !== undefined && "agentDir" in source) {
    const value = source.agentDir;
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return;
}

export function resolveAgentDir(ctx?: { readonly cwd: string }, event?: object): string {
  return resolve(agentDir(ctx) ?? agentDir(event) ?? getPiAgentDir());
}
