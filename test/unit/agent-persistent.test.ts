import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ProjectTrustStore,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { generation, parkedAuthority } from "../../src/agent/generation.ts";
import { actor, inspectActorClaim, wakeActor } from "../../src/agent/process.ts";
import { enqueue, launchAt, list, ownerDirectory, write } from "../../src/agent/storage.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, record, text, textAt } from "../support/assertions.ts";
import { dead, until } from "../support/single-agent-runtime.ts";
import { astra, hostError, installProvider } from "../support/agent-persistent-provider.ts";

async function parkResident(base: string, launch: Launch): Promise<void> {
  const current = actor(base, launch);
  assert.ok(current);
  fs.writeFileSync(path.join(launch.cwd, `park-${current.pid}`), "");
  await until(() => generation(current.directory, current).exit !== undefined, "idle worker parks");
  assert.equal(parkedAuthority(current.directory)?.cwd, launch.cwd);
}

async function failedModeChange(
  base: string,
  launch: Launch,
  resume: () => Promise<string>,
): Promise<void> {
  await parkResident(base, launch);
  const dir = path.join(base, launch.rootId);
  const marker = path.join(dir, "cwd-initialized.json");
  const journal = fs.readFileSync(launch.sessionFile);
  const saved = fs.readFileSync(marker);
  write(marker, {});
  const id = text(json(await resume())["id"]);
  const failed = actor(base, launch);
  assert.ok(failed);
  await until(
    () => generation(dir, failed).exit !== undefined,
    "failed worker exits before adoption",
  );
  assert.equal(generation(dir, failed).wakeFailure?.beforeOpen?.actorToken, failed.token);
  assert.deepEqual(fs.readFileSync(launch.sessionFile), journal);
  const result = path.join(base, id, "result.json");
  const terminal = fs.readFileSync(result, "utf8");
  assert.equal(json(terminal)["status"], "failed");
  fs.writeFileSync(marker, saved);
  const next = launchAt(base, id, launch.owner);
  const steer = enqueue(base, next, { action: "steer", prompt: "barrier" });
  await wakeActor(base, next);
  const admissions = path.join(dir, "admissions");
  await until(
    () => fs.existsSync(path.join(admissions, `${steer}.json`)),
    "wake inspects the later command",
  );
  assert.equal(fs.existsSync(path.join(admissions, `${id}.json`)), false);
  assert.equal(fs.readFileSync(result, "utf8"), terminal);
}

nodeTest(
  "persistent delegation validates before launch and drives native child requests across continuations",
  async (t) => {
    const agentDir = getPiAgentDir();
    const cwd = text(process.env["HOME"]);
    installProvider(agentDir);
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [agents] },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const model = services.modelRuntime.getModel("google", "gemini-4-carbon");
    const child = services.modelRuntime.getModel("chatgpt-rotate", "gpt-6.3-astra");
    assert.ok(model && child);
    const sessionManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      model,
      thinkingLevel: "high",
    });
    const hold = path.join(cwd, "hold");
    t.after(async () => {
      fs.rmSync(hold, { force: true });
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(session.dispose.bind(session));
    });
    await session.bindExtensions({ mode: "print" });
    const owner = sessionManager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const execute = async (name: string, args: object, signal?: AbortSignal) => {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool);
      return tool.execute("test", args, signal);
    };
    const call = async (name: string, args: object, signal?: AbortSignal) =>
      textAt((await execute(name, args, signal)).content);
    const delegate = (args: object) => call("delegate", { prompt: "Start", ...args });
    const run = (id: string, args: object) =>
      call("agent_runs", { action: "continue", id, prompt: "Continue", ...args });
    const conflict =
      'persistent: true cannot be combined with thinking (received "high"); omit thinking so persistent mode manages reasoning.';
    await assert.rejects(delegate({ persistent: true, thinking: "high" }), { message: conflict });
    await assert.rejects(delegate({ persistent: true, model: `${astra}:high` }), {
      message: conflict,
    });
    await assert.rejects(
      call("agent_runs", { action: "list", persistent: false }),
      /only supported with action: "continue"/,
    );
    const previous = sessionManager.getLeafId();
    const hosted = {
      ...fauxAssistantMessage("Hosted"),
      api: child.api,
      provider: child.provider,
      model: child.id,
      persistentDeadline: { deadline: "2030-01-01T00:00:00Z", reason: "activated" as const },
    };
    sessionManager.appendMessage(hosted);
    await assert.rejects(
      delegate({ model: astra, context: "fork" }),
      /persistent: true.*context: "fresh"/,
    );
    assert.deepEqual(list(base), []);
    const cancelProbe = async (target: string, name: string, args: object) => {
      const extensions = path.join(target, ".pi/extensions");
      fs.mkdirSync(extensions, { recursive: true });
      const blocker = path.join(extensions, "blocked.js");
      const marker = path.join(target, "probe.pid");
      fs.writeFileSync(
        blocker,
        `
import fs from "node:fs";
export default async function blocked() {
  process.on("SIGTERM", () => {});
  fs.writeFileSync("probe.pid", String(process.pid));
  await new Promise(resolve => setTimeout(resolve, 30000));
}`,
      );
      const before = list(base);
      const controller = new AbortController();
      const pending = assert.rejects(call(name, args, controller.signal), { name: "AbortError" });
      try {
        await until(() => fs.existsSync(marker), "target extension starts in the isolated probe");
      } finally {
        controller.abort();
        await pending;
        fs.unlinkSync(blocker);
      }
      const pid = Number(fs.readFileSync(marker, "utf8"));
      await until(() => dead(pid), "cancelled probe exits");
      assert.deepEqual(list(base), before);
    };
    const blocked = path.join(cwd, "blocked");
    fs.mkdirSync(blocked);
    new ProjectTrustStore(agentDir).set(blocked, true);
    await cancelProbe(blocked, "delegate", { prompt: "Start", model: astra, cwd: blocked });
    if (previous === null) {
      sessionManager.resetLeaf();
    } else {
      sessionManager.branch(previous);
    }
    const setPersistent: unknown = Reflect.get(session, "setPersistent");
    if (typeof setPersistent !== "function") {
      await assert.rejects(delegate({ persistent: true }), { message: hostError });
      await assert.rejects(delegate({ model: astra, persistent: true }), { message: hostError });
      assert.deepEqual(list(base), []);
      return;
    }
    await assert.rejects(
      delegate({ persistent: true }),
      /google\/gemini-4-carbon does not support persistent mode.*openai-codex\/gpt-6\.3-astra/,
    );
    assert.deepEqual(list(base), []);

    fs.writeFileSync(hold, "");
    const reply = await execute("delegate", { prompt: "Start", model: astra, persistent: true });
    const receipt = json(textAt(reply.content));
    const sessionFile = text(record(reply.details)["sessionFile"]);
    assert.equal(receipt["sessionFile"], undefined);
    const id = text(receipt["id"]);
    assert.equal(sessionFile, launchAt(base, id, owner).sessionFile);
    assert.equal(receipt["persistent"], true);
    assert.equal(receipt["thinking"], undefined);
    const settled = (key: string) => fs.existsSync(path.join(base, key, "result.json"));
    const inspect = (key: string) => call("agent_runs", { action: "inspect", id: key });
    const result = async (key: string) => {
      await until(() => settled(key), "child publishes its canonical result");
      const status = await inspect(key);
      assert.match(status, /: completed;/, status);
      return json(fs.readFileSync(path.join(base, key, "output.txt"), "utf8"));
    };
    await until(
      () => fs.existsSync(path.join(cwd, "request")) || settled(id),
      "child reaches the provider",
    );
    assert.match(await inspect(id), /persistent · \d+s elapsed/);
    assert.match(await call("agent_runs", { action: "list" }), /persistent · \d+s elapsed/);
    await assert.rejects(run(id, { persistent: false }), /Cannot change persistent while steering/);
    assert.equal(json(await run(id, {}))["receipt"], "guidance");
    fs.unlinkSync(hold);
    assert.deepEqual(await result(id), { persistent: true, clock: true });
    assert.match(await inspect(id), /persistent · \d+s elapsed/);
    assert.match(await call("agent_runs", { action: "list" }), /persistent · \d+s elapsed/);

    await assert.rejects(run(id, { thinking: "high", persistent: true }), { message: conflict });
    await assert.rejects(run(id, { thinking: "high" }), /pass persistent: false/);
    assert.deepEqual(list(base), [id]);
    const continued = json(await run(id, {}));
    assert.equal(continued["persistent"], true);
    const successor = text(continued["id"]);
    assert.equal(launchAt(base, successor, owner).persistent, true);
    assert.deepEqual(await result(successor), { persistent: true, clock: true });
    const reads = t.mock.method(fs.promises, "readFile");
    const streams = t.mock.method(fs, "createReadStream");
    syncBuiltinESMExports();
    const fixed = json(
      await run(id, { persistent: false, thinking: "low" }).finally(() => {
        reads.mock.restore();
        streams.mock.restore();
        syncBuiltinESMExports();
      }),
    );
    assert.ok(!reads.mock.calls.some(({ arguments: args }) => args[0] === sessionFile));
    assert.ok(!streams.mock.calls.some(({ arguments: args }) => args[0] === sessionFile));
    assert.equal(fixed["thinking"], "low");
    assert.deepEqual(await result(text(fixed["id"])), {
      persistent: false,
      thinking: "low",
      clock: false,
    });
    assert.equal(launchAt(base, id, owner).persistent, true);
    const enabled = json(await run(id, { persistent: true }));
    assert.deepEqual(await result(text(enabled["id"])), { persistent: true, clock: true });
    // Moving to another project forces a cold worker to restore the same journal.
    const other = path.join(cwd, "reopen");
    fs.mkdirSync(other);
    const cold = json(await run(id, { cwd: other }));
    assert.equal(cold["sessionId"], receipt["sessionId"]);
    assert.equal(cold["persistent"], true);
    assert.deepEqual(await result(text(cold["id"])), { persistent: true, clock: true });
    const restored = json(await run(id, { persistent: false }));
    assert.deepEqual(await result(text(restored["id"])), {
      persistent: false,
      thinking: "low",
      clock: false,
    });
    await failedModeChange(base, launchAt(base, text(restored["id"]), owner), () =>
      run(id, { persistent: true }),
    );

    const project = path.join(cwd, "child-project");
    installProvider(path.join(project, ".pi"), true);
    new ProjectTrustStore(agentDir).set(project, true);
    assert.equal(services.modelRuntime.getModel("project-only", "gpt-6.3-astra"), undefined);
    const local = json(
      await delegate({
        cwd: project,
        model: "project-only/gpt-6.3-astra",
        persistent: true,
      }),
    );
    const localId = text(local["id"]);
    assert.equal((await result(localId))["persistent"], true);
    assert.equal(Reflect.get(globalThis, "__LEAKED"), undefined);
    const launch = launchAt(base, localId, owner);
    const live = inspectActorClaim(base, launch);
    assert.equal(live.kind, "actor-live");
    assert.equal(live.process.hostedDeadline, true);
    await call("agent_runs", { action: "stop", id: localId });
    await until(
      () => inspectActorClaim(base, launch).kind === "actor-exited",
      "worker exits before cold preflight",
    );
    await cancelProbe(project, "agent_runs", { action: "continue", id: localId, prompt: "Repeat" });
    await assert.rejects(run(localId, { persistent: false }), /persistent: true.*context: "fresh"/);
    const reopened = json(await run(localId, {}));
    assert.equal((await result(text(reopened["id"])))["persistent"], true);
    const expire = async () => {
      fs.writeFileSync(path.join(project, "expire"), "");
      const expired = text(json(await run(localId, {}))["id"]);
      await until(() => settled(expired), "hosted deadline terminates the run");
      assert.match(await inspect(expired), /: failed;[\s\S]*Persistent deadline reached/);
    };
    // A handled input never owns a provider request. The next, unrelated native
    // wake must not inherit any renewal flag from that delegated prompt.
    await expire();
    const handled = text(json(await run(localId, { prompt: "Handle locally" }))["id"]);
    await until(() => settled(handled), "input hook handles the delegated prompt");
    assert.ok(fs.existsSync(path.join(project, "handled")));
    const handledStatus = await inspect(handled);
    assert.match(handledStatus, /handled by an extension input hook/);
    assert.doesNotMatch(handledStatus, /Native run produced no terminal assistant message/);
    fs.writeFileSync(path.join(project, "wake"), "");
    const renewal = path.join(project, "wake-renewal");
    await until(() => fs.existsSync(renewal), "independent wake reaches the provider");
    assert.equal(fs.readFileSync(renewal, "utf8"), "false");
    for (const restart of [false, true]) {
      await expire();
      if (restart) {
        await call("agent_runs", { action: "stop", id: localId });
        await until(
          () => inspectActorClaim(base, launch).kind === "actor-exited",
          "expired child exits",
        );
      }
      const renewed = await result(text(json(await run(localId, {}))["id"]));
      assert.equal(renewed["renewed"], true);
    }
    // Only the resident child now has this provider. A fresh registry would lose it.
    fs.unlinkSync(path.join(project, ".pi/extensions/responses.js"));
    const resumed = json(await run(localId, {}));
    const resumedId = text(resumed["id"]);
    const resumedResult = await result(resumedId);
    assert.equal(resumedResult["persistent"], true);
    assert.equal(resumedResult["renewed"], undefined);
    const before = list(base);
    await assert.rejects(
      run(resumedId, { persistent: false }),
      /persistent: true.*context: "fresh"/,
    );
    await assert.rejects(
      run(resumedId, { cwd: other }),
      /project-only\/gpt-6.3-astra is unavailable/,
    );
    assert.deepEqual(list(base), before);
    assert.equal(fs.existsSync(path.join(base, resumedId, "successor.json")), false);
    assert.equal(Reflect.get(globalThis, "__LEAKED"), undefined);

    // No delegated turn or settlement event accompanies these resident changes.
    const compact = async (action: "compact" | "reset") => {
      fs.writeFileSync(path.join(project, action), "");
      const done = path.join(project, `${action}-done`);
      await until(() => fs.existsSync(done), `resident completes ${action}`);
      assert.equal(fs.readFileSync(done, "utf8"), "ok");
    };
    await compact("compact");
    assert.equal(inspectActorClaim(base, launch).process?.hostedDeadline, true);
    await assert.rejects(
      run(resumedId, { persistent: false }),
      /persistent: true.*context: "fresh"/,
    );
    await compact("reset");
    assert.equal(inspectActorClaim(base, launch).process?.hostedDeadline, false);
    fs.writeFileSync(path.join(project, "switch"), "");
    await until(
      () => inspectActorClaim(base, launch).process?.model?.provider === "chatgpt-rotate",
      "resident publishes the selected model between turns",
    );
    await assert.rejects(run(resumedId, {}), /model snapshot changed/);
    installProvider(path.join(project, ".pi"), true);
    await parkResident(base, launch);
    await assert.rejects(run(resumedId, {}), /model snapshot changed/);
    await assert.rejects(run(resumedId, { persistent: false }), /model snapshot changed/);
    const switched = launchAt(base, resumedId, owner);
    await wakeActor(base, switched);
    const failed = actor(base, switched);
    assert.ok(failed);
    await until(
      () => generation(failed.directory, failed).exit !== undefined,
      "mismatched restore exits",
    );
    assert.match(
      generation(failed.directory, failed).wakeFailure?.reason ?? "",
      /model snapshot changed/,
    );

    await session.waitForIdle();
    await session.setModel(child);
    session.setThinkingLevel("low");
    Reflect.apply(setPersistent, session, [true]);
    const fork = json(await delegate({ context: "fork" }));
    assert.deepEqual(await result(text(fork["id"])), {
      persistent: false,
      thinking: "low",
      clock: false,
    });
    assert.equal(Reflect.get(session, "persistent"), true);
  },
);
