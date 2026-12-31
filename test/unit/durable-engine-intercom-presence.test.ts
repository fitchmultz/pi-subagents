import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { numberValue, records } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "external discovery forwards device and first-match choices without changing early results",
  async () => {
    const listed: unknown[] = [];
    const early = { peers: ["pi-peer-full-address@desk"], skippedDevices: ["slower"] };
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("Unexpected send"),
        list: async (input) => {
          listed.push(input);
          return input.firstMatch === true ? early : { peers: ["away"] };
        },
        status: async (_context, input) => {
          assert.deepEqual(input, { scope: "project", conversationId: 64 });
          return { connected: true };
        },
      },
    });
    const list = { action: "list", external: true };
    await h.call("intercom", { ...list, to: "away", scope: "project", children: true });
    assert.deepEqual(listed.splice(0), [
      { resolveTarget: "away", scope: "project", children: true, conversationId: 1 },
    ]);
    for (const options of [
      { scope: "project", device: "all" },
      { scope: "project", device: "desk" },
      { device: "desk", firstMatch: false },
    ]) {
      const result = await h.execution("intercom", { ...list, ...options }, undefined, 64);
      assert.deepEqual(listed.splice(0), [{ ...options, conversationId: 64 }]);
      assert.equal(result.details["action"], "list");
      assert.deepEqual(result.output["peers"], ["away"]);
    }
    const match = { scope: "project", device: "all", firstMatch: true };
    assert.deepEqual(
      await h.call("intercom", { ...list, to: "Peer", ...match }, undefined, 64),
      early,
    );
    assert.deepEqual(listed, [{ resolveTarget: "Peer", ...match, conversationId: 64 }]);
    const status = await h.execution(
      "intercom",
      { action: "status", external: true, scope: "project" },
      undefined,
      64,
    );
    assert.equal(status.details["action"], "status");
    assert.equal(status.output["connected"], true);
  },
);

nodeTest(
  "bridge-only options and invalid first-match combinations cannot route locally",
  async () => {
    const h = memory();
    const send = { action: "send", to: "main", message: "only remote" };
    for (const args of [
      { action: "list", device: "desk" },
      { action: "list", scope: "project" },
      { action: "list", children: false },
      { action: "last", to: "away", entryId: "entry" },
      { action: "last", to: 1, entryId: 42, exact: true },
      { ...send, exact: false },
      { ...send, attachments: [] },
    ]) {
      await assert.rejects(h.call("intercom", args), /external: true/);
    }
    await assert.rejects(
      h.call("intercom", { action: "list", external: true, exact: true }),
      /only valid for send and last/,
    );
    await assert.rejects(
      h.call("intercom", { action: "list", device: "all", firstMatch: true }),
      /external: true/,
    );
    for (const args of [
      { action: "list" },
      { action: "list", device: "desk" },
      { action: "status", device: "all" },
    ]) {
      await assert.rejects(
        h.call("intercom", { ...args, external: true, firstMatch: true }),
        /firstMatch.*list.*device.*all/,
      );
    }
    assert.deepEqual(await h.call("intercom", { action: "list", firstMatch: false }), {
      peers: [{ conversationId: 1, name: "main" }],
    });
    for (const children of [true, false]) {
      await assert.rejects(
        h.call("intercom", { external: true, action: "list", device: "all", children }),
        /Omit children with device/,
      );
    }
    assert.equal(h.admissions.length, 0);
  },
);

for (const external of [false, true]) {
  nodeTest(
    `${external ? "external" : "local"} claims normalize and validate presence before changing it`,
    async () => {
      const forwarded: unknown[] = [];
      const h = memory({
        externalTransport: {
          send: async () => assert.fail("Unexpected send"),
          claim: async (input) => {
            forwarded.push(input);
            return { ok: true };
          },
        },
      });
      const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
      const child = numberValue(run["conversationId"]);
      const claim = (args: { workingOn?: string; message?: string }) =>
        h.execution("intercom", { action: "claim", external, ...args }, undefined, child);
      const childClaim = async () => {
        const peers = records((await h.call("intercom", { action: "list" }))["peers"]);
        const peer = peers.find((candidate) => candidate["conversationId"] === child);
        assert.ok(peer);
        return peer["workingOn"];
      };
      const atLimit = "🪴".repeat(128);
      for (const [args, workingOn] of [
        [{ workingOn: "  reviewing\n\tdocs  " }, "reviewing docs"],
        [{ workingOn: "  \n\t ", message: "ignored" }, ""],
        [{ message: "  from\tmessage  " }, "from message"],
        [{ workingOn: "", message: "ignored" }, ""],
        [{ workingOn: `  ${atLimit}  ` }, atLimit],
      ] as const) {
        const result = await claim(args);
        assert.equal(result.details["status"], workingOn === "" ? "cleared" : "updated");
        if (external) {
          assert.deepEqual(forwarded.splice(0), [{ workingOn, conversationId: child }]);
        } else {
          assert.deepEqual(result.output, { workingOn });
          assert.equal(await childClaim(), workingOn === "" ? undefined : workingOn);
        }
      }
      await assert.rejects(claim({}), /requires workingOn or message/);
      const tooLong = `${atLimit}x`;
      await assert.rejects(
        claim(external ? { message: tooLong } : { workingOn: tooLong }),
        /256 UTF-16/,
      );
      assert.deepEqual(forwarded, []);
      assert.equal(await childClaim(), external ? undefined : atLimit);
    },
  );
}
