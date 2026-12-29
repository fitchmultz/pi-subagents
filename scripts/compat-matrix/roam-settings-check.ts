import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertArray,
  assertFunction,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  getProp,
  importDynamicModule,
  pollUntil,
} from "./common.ts";
import type { RoamOverseerHost } from "./roam-overseer-check.ts";

const KIND = "fitchmultz.subagents.tools";
const PREFIX = "fitchmultz__subagents__tools__";

export async function checkRoamSettingsStore(
  host: RoamOverseerHost,
  roamRoot: string,
  plugin: string,
): Promise<string> {
  const ctx = host.backgroundContext;
  const api = join(roamRoot, "dist/src/api/v1");
  const { isLockRefusal, OneThing, ServerRuntime, ThingKinds } = await importDynamicModule(
    join(api, "server.js"),
  );
  const { KindHooks, PolicySnapshots } = await importDynamicModule(
    join(roamRoot, "dist/src/things/contract.server.js"),
  );
  const { owner, thingsStore } = await importDynamicModule(join(api, "testing.js"));
  const server = await host.testServer({ plugins: [plugin, host.testModelProvider] }, ctx);
  let harness: unknown;
  try {
    const local = getProp(server, "host");
    const registry = async (token: unknown) =>
      getProp(await callAsyncMethod(local, "registry", token, ctx), "value");
    const hooks = getProp(callMethod(await registry(KindHooks), "get", KIND), "value");
    const policy = getProp(getProp(hooks, "policy"), "value");
    const run = (method: string, ...args: unknown[]) =>
      callAsyncMethod(
        local,
        "root",
        (root: unknown) => callAsyncMethod(policy, method, ...args, root),
        ctx,
      );
    const read = (thing: unknown) => run("read", thing);
    const piSwitches = await callAsyncMethod(local, "get", OneThing, { kind: KIND }, ctx);
    const seedValue = getProp(piSwitches, "thing");
    await pollUntil(() => getProp(seedValue, "value") !== "", "the global Pi Subagents seed");
    const seed = assertString(getProp(seedValue, "value"), "global switches id");
    callMethod(piSwitches, "release");
    assert.deepEqual(await read(seed), { disabled: [] });

    const fileOrder = ["manage", "intercom", "delegate", "intercom"];
    const kindOrder = ["delegate", "intercom", "manage"];
    assert.deepEqual(
      await run("convert", seed, {
        disabled: { kind: "given", value: fileOrder, recorded: false },
      }),
      { disabled: { kind: "converted", value: kindOrder } },
    );
    assert.deepEqual(await run("apply", seed, { disabled: fileOrder }), {
      disabled: { kind: "written" },
    });
    assert.deepEqual(await read(seed), { disabled: kindOrder });

    harness = await host.testHarness(server, { plugins: [plugin], settings: "agent thing" }, ctx);
    const workspace = getProp(harness, "workspace");
    const open = await callAsyncMethod(harness, "harness", ctx);
    const root = await callAsyncMethod(getProp(open, "durable"), "root", ctx);
    const offeredTools = async () => {
      const agent = assertRecord(await callAsyncMethod(root, "agent", ctx), "root agent");
      return assertArray(agent.tools, "root tools")
        .map((tool) => assertString(getProp(tool, "name"), "tool name"))
        .filter((name) => name.startsWith(PREFIX));
    };
    const intercomOffered = async () => (await offeredTools()).includes(`${PREFIX}intercom`);
    await callAsyncMethod(open, "ready", ctx);
    assert.equal(
      (await offeredTools()).join(","),
      `${PREFIX}agent_runs`,
      "the first agent respects Global's switches",
    );
    const things = await assertFunction(thingsStore, "thingsStore")(local, ctx);
    const own = await callAsyncMethod(
      things,
      "make",
      {
        kind: KIND,
        workspace,
        name: "Session switches",
        input: { disabled: ["manage", "intercom", "manage"] },
        by: { kind: "plugin", plugin: "test.settings" },
      },
      ctx,
    );
    assert.deepEqual(await read(own), { disabled: ["intercom", "manage"] });

    const kind = getProp(callMethod(await registry(ThingKinds), "get", KIND), "value");
    const served = assertArray(getProp(kind, "served"), "served switch contracts");
    const contract = getProp(served.at(-1), "contract");
    await callAsyncMethod(
      local,
      "root",
      async (call: unknown) => {
        const ref = await callAsyncMethod(call, "get", contract, { workspace, thing: own });
        const toggle = (tool: string, on: boolean) =>
          callAsyncMethod(ref, "switchTool", { tool, on }, call);
        const expected = ["agent_runs", "intercom", "manage"];
        assert.deepEqual(await toggle("agent_runs", false), expected);
        assert.deepEqual(await toggle("agent_runs", false), expected);
        assert.deepEqual(await toggle("intercom", true), ["agent_runs", "manage"]);
      },
      ctx,
      { principal: await assertFunction(owner, "owner")(server, ctx) },
    );
    assert.deepEqual(await read(own), { disabled: ["agent_runs", "manage"] });
    await pollUntil(intercomOffered, "the nearer switch to offer Intercom");
    await callAsyncMethod(things, "remove", { workspace, thing: own }, ctx);
    await pollUntil(
      async () =>
        assertArray(getProp(await read(own), "disabled"), "retired switches").length === 0,
      "the removed switches document to clear",
    );
    await pollUntil(
      async () => !(await intercomOffered()),
      "Global's switch to hide Intercom again",
    );

    const dataDir = assertString(getProp(server, "dataDir"), "server.dataDir");
    writeFileSync(
      join(dataDir, "pi.json"),
      JSON.stringify({
        kinds: { [KIND]: { value: { disabled: fileOrder }, lock: true } },
      }),
      { mode: 0o600 },
    );
    await callAsyncMethod(getProp(await registry(ServerRuntime), "config"), "reconcile", ctx);
    const policyState = await callAsyncMethod(local, "registry", PolicySnapshots, ctx);
    const bound = () => {
      const locked = getProp(getProp(policyState, "value"), "locked");
      return locked instanceof Map ? getProp(callMethod(locked, "get", KIND), "fields") : undefined;
    };
    await pollUntil(() => bound() !== undefined, "the switch lock to be in force");
    assert.deepEqual(callMethod(bound(), "get", "disabled"), { kind: "value", value: kindOrder });
    assert.deepEqual(await run("apply", seed, { disabled: ["intercom", "manage", "delegate"] }), {
      disabled: { kind: "written" },
    });
    await assert.rejects(
      run("apply", seed, { disabled: ["delegate"] }),
      (error: unknown) => assertFunction(isLockRefusal, "isLockRefusal")(error) === true,
    );
    assert.deepEqual(await read(seed), { disabled: kindOrder });
    assert.deepEqual(getProp(server, "errors"), []);
    assert.deepEqual(getProp(harness, "errors"), []);
    return "made, set, toggled, removed, and locked switches in canonical order";
  } finally {
    try {
      if (harness !== undefined) {
        await callAsyncMethod(harness, "close", ctx);
      }
    } finally {
      await callAsyncMethod(server, "close", ctx);
    }
  }
}
