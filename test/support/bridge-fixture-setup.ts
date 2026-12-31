import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { tempRootParent } from "../../scripts/fork-host.mjs";
import { json } from "./assertions.ts";
import { deferCleanup, setTestEnv } from "./cleanup.ts";
import { exec, parseCredential, type Credential } from "./intercom-bridge.ts";
import { repo } from "./intercom-bridge-integration.ts";

export function bridgeHome(t: TestContext): { root: string; env: NodeJS.ProcessEnv } {
  const temp = mkdtempDisposableSync(join(tempRootParent(), "pib-"));
  deferCleanup(t, () => temp.remove());
  const root = temp.path;
  setTestEnv(t, {
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_INTERCOM_RUNTIME_DIR: join(root, "ic"),
    TMPDIR: root,
  });
  return { root, env: { ...process.env, HOME: root, TMP: root, TEMP: root } };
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
