import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { json } from "./assertions.ts";
import { deferCleanup } from "./cleanup.ts";
import { exec, parseCredential, type Credential } from "./intercom-bridge.ts";
import { repo } from "./intercom-bridge-integration.ts";

export function bridgeHome(t: TestContext): { root: string; env: NodeJS.ProcessEnv } {
  const temp = mkdtempDisposableSync("/tmp/pib-");
  deferCleanup(t, () => temp.remove());
  const root = temp.path;
  const local = {
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_INTERCOM_RUNTIME_DIR: join(root, "ic"),
    TMPDIR: root,
  };
  for (const [key, value] of Object.entries(local)) {
    const previous = process.env[key];
    process.env[key] = value;
    deferCleanup(t, () => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    });
  }
  return { root, env: { ...process.env, HOME: root, TMP: root, TEMP: root, ...local } };
}

export async function bridgeKeys(
  root: string,
  env: Readonly<NodeJS.ProcessEnv>,
  name = "client",
): Promise<{ credential: Credential; configPath: string }> {
  const keys = join(root, "keys");
  const { stdout } = await exec(
    process.execPath,
    [
      join(repo, "scripts/intercom-bridge-credentials.mjs"),
      "init",
      keys,
      name,
      "--cwd",
      root,
      "--port",
      "0",
    ],
    { env },
  );
  return { credential: parseCredential(json(stdout)), configPath: join(keys, "config.json") };
}
