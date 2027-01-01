import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { actorKey } from "../../src/agent/actor-spawn.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";

export type FixtureActorProof = "local" | "remote";

interface FixtureActor {
  readonly claim: (directory: string, token: string, proof?: FixtureActorProof) => void;
  readonly identity: ReturnType<typeof ownIdentity>;
  readonly reap: () => Promise<void>;
}

export async function spawnFixtureActor(t: TestContext): Promise<FixtureActor> {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  const reap = async () => {
    child.stdin.end();
    await exited;
  };
  t.after(reap);
  await once(child, "spawn");
  assert.ok(child.pid !== undefined);
  const identity = ownIdentity(child.pid);
  let localActors: Map<string, typeof child> | undefined;
  const claim = (directory: string, token: string, proof?: FixtureActorProof) => {
    // Retain real remote birth checks where available; Termux may need the local handle.
    const local = proof === "local" || (proof === undefined && identity.identity === "unverified");
    const record = { ...identity, identity: local ? "unverified" : identity.identity, token };
    if (local) {
      if (localActors === undefined) {
        const key = Symbol.for("@fitchmultz/pi-subagents/local-actors");
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        localActors = new Map();
        Object.defineProperty(globalThis, key, { configurable: true, value: localActors });
        t.after(() => {
          if (previous === undefined) {
            Reflect.deleteProperty(globalThis, key);
          } else {
            Object.defineProperty(globalThis, key, previous);
          }
        });
      }
      localActors.set(actorKey({ directory, ...record }), child);
    }
    write(path.join(directory, "actor.lock", "process.json"), record);
  };
  return { claim, identity, reap };
}

export function usageLaunch(sessionFile: string): Launch {
  return {
    version: 1,
    id: "run",
    rootId: "run",
    owner: "parent",
    cwd: path.dirname(sessionFile),
    agentDir: path.dirname(sessionFile),
    sdk: "unused",
    entry: "unused",
    sessionFile,
    sessionId: "child",
    prompt: "Exact task",
    context: "fresh",
    provider: "p",
    model: "selected",
    thinking: "off",
    trusted: false,
    createdAt: 1,
  };
}
