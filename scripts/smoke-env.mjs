import { join } from "node:path";
import { sanitizedEnv } from "./fork-host.mjs";

/**
 * Start from the sanitized parent environment and add only isolated smoke paths.
 * @param {{ home: string, agentDir: string, runtimeDir: string, path?: string | undefined, extra?: NodeJS.ProcessEnv | undefined }} options
 * @returns {NodeJS.ProcessEnv & { HOME: string, PI_CODING_AGENT_DIR: string, PI_INTERCOM_RUNTIME_DIR: string }}
 */
export function isolatedSmokeEnv({ home, agentDir, runtimeDir, path, extra = {} }) {
  return {
    ...sanitizedEnv(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_INTERCOM_RUNTIME_DIR: runtimeDir,
    PI_OFFLINE: "1",
    PATH: path ?? process.env.PATH ?? "",
    ...extra,
  };
}
