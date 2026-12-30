import { join } from "node:path";
import { sanitizedEnv } from "./fork-host.mjs";

/**
 * Start from the sanitized parent environment and add only isolated smoke paths.
 * @param {{ home: string, agentDir: string, runtimeDir: string, path?: string | undefined, extra?: NodeJS.ProcessEnv | undefined }} options
 * @returns {NodeJS.ProcessEnv & { HOME: string, PI_CODING_AGENT_DIR: string, PI_INTERCOM_RUNTIME_DIR: string }}
 */
export function isolatedSmokeEnv({ home, agentDir, runtimeDir, path, extra = {} }) {
  const env = { ...sanitizedEnv() };
  delete env["CODEX_HOME"];
  delete env["NODE_OPTIONS"];
  delete env["PI_FORK_DIR"];
  for (const key of Object.keys(env)) {
    if (key.startsWith("XDG_") || key.startsWith("PI_HOST_")) {
      delete env[key];
    }
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_INTERCOM_RUNTIME_DIR: runtimeDir,
    PI_OFFLINE: "1",
    PATH: path ?? process.env["PATH"] ?? "",
    ...extra,
  };
}
