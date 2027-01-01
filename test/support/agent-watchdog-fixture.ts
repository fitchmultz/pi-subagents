import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Mock, MockFunctionCall, TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import type { ownIdentity } from "../../src/agent/process.ts";
import { enqueue, ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { spawnFixtureActor, usageLaunch, type FixtureActorProof } from "./agent-launch.ts";
import { createNativeSessionFixture, type NativeSessionFixture } from "./native-session.ts";

interface WatchdogFixture extends Pick<NativeSessionFixture, "session" | "context" | "faux"> {
  owner: string;
  base: string;
  launch: (id: string, age?: number, rootId?: string) => Launch;
  claim: (rootId: string, proof?: FixtureActorProof) => void;
  identity: ReturnType<typeof ownIdentity>;
  reap: () => Promise<void>;
  finish: (id: string) => void;
  close: (processExiting?: true) => Promise<void>;
  scan: () => Promise<unknown>;
  send: Mock<NativeSessionFixture["pi"]["sendMessage"]>;
  types: () => string[];
}

export async function main(
  t: TestContext,
  ids: string[],
  mode: "tui" | "rpc" | "print" = "print",
  proof?: FixtureActorProof,
): Promise<WatchdogFixture> {
  const actor = await spawnFixtureActor(t);
  const { identity, reap } = actor;
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.inMemory(process.cwd());
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true });
  const claim = (rootId: string, claimProof = proof) =>
    actor.claim(runDirectory(base, rootId), rootId, claimProof);
  const launch = (id: string, age = 0, rootId = id) => {
    const run = {
      ...usageLaunch(path.join(base, rootId, "child.jsonl")),
      owner,
      id,
      rootId,
      ...(rootId === id ? {} : { predecessor: rootId }),
      name: `test ${id}`,
      createdAt: Date.now() - age * 1000,
    };
    write(path.join(runDirectory(base, id), "launch.json"), run);
    enqueue(base, run, { action: "run" });
    claim(rootId);
    return run;
  };
  ids.forEach((id, age) => {
    launch(id, age);
  });
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
    configure: agents,
    mode,
  });
  const { session, pi, faux, context } = native;
  let closed = false;
  const close = async (processExiting?: true) => {
    if (!closed) {
      closed = true;
      await reap();
      const event = {
        type: "session_shutdown",
        reason: "quit",
        ...(processExiting === true ? { processExiting } : {}),
      } as const;
      await session.extensionRunner.emit(event);
    }
  };
  t.after(async () => {
    await close();
    await native.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const send = t.mock.method(pi, "sendMessage");
  const types = () => send.mock.calls.map((call) => call.arguments[0].customType);
  const scan = () => session.extensionRunner.emit({ type: "agent_settled", aborted: false });
  const finish = (id: string) => {
    write(path.join(base, id, "result.json"), {
      owner,
      id,
      status: "completed",
      endedAt: Date.now(),
    });
  };
  return {
    session,
    context,
    owner,
    base,
    launch,
    claim,
    identity,
    reap,
    finish,
    close,
    scan,
    faux,
    send,
    types,
  };
}

export async function timedMain(
  t: TestContext,
  ids: string[],
  proof?: FixtureActorProof,
): Promise<WatchdogFixture & { deadlines: () => MockFunctionCall<typeof setTimeout>[] }> {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const timeout = t.mock.method(globalThis, "setTimeout");
  const deadlines = () => timeout.mock.calls.filter(({ arguments: args }) => args[1] === 180_000);
  const fixture = await main(t, ids, "print", proof);
  await fixture.scan();
  if (ids.length > 0) {
    await t.waitFor(() => assert.equal(deadlines().length, 1), { interval: 5 });
  }
  return { ...fixture, deadlines };
}
