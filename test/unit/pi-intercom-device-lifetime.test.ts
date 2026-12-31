import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { listDeviceLeads, RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { numberValue, readJson, record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

const target = { kind: "remote", device: "peer", name: "recipient", origin: "home" } as const;
const sender = { sessionId: null, listSessions: async () => [] };
const message = {
  from: { id: "sender", name: "sender", cwd: "/fixture" },
  options: { text: "test", messageId: "fixture-message" },
};

function assertSend(
  error: unknown,
  kind: "unconfirmed" | "not-sent",
  wording: RegExp,
  messageId?: string,
): true {
  assert.ok(error instanceof SendError);
  assert.equal(error.outcome.kind, kind);
  if (messageId !== undefined) {
    assert.equal(error.outcome.messageId, messageId);
  }
  assert.match(error.message, wording);
  return true;
}

const cases = [
  [
    "list",
    "cancel",
    async (remote, signal) => {
      assert.deepEqual(await remote.list("peer", signal), {
        listings: [{ device: "peer", failure: "not listed: cancelled" }],
      });
    },
  ],
  [
    "leads",
    "cancel",
    async (_remote, signal) => {
      assert.equal(await listDeviceLeads("peer", "home", signal), undefined);
    },
  ],
  [
    "last",
    "timeout",
    async (remote, signal) => {
      await assert.rejects(remote.last(target, {}, signal), /recipient@peer: ssh timed out/u);
    },
  ],
  [
    "last batch",
    "cancel",
    async (remote, signal) => {
      const [item] = await remote.lastBatch([target], {}, signal);
      assert.ok(item?.ok === false);
      assert.match(String(item.error), /The operation was aborted/u);
    },
  ],
  [
    "send",
    "timeout",
    async (remote, signal) => {
      await assert.rejects(remote.send(sender, target, { ...message, signal }), (error: unknown) =>
        assertSend(error, "unconfirmed", /Delivery unknown.*ssh timed out/u, "fixture-message"),
      );
    },
  ],
  [
    "send before handoff",
    "cancel",
    async (remote, signal) => {
      await assert.rejects(remote.send(sender, target, { ...message, signal }), (error: unknown) =>
        assertSend(error, "not-sent", /Cancelled/u, "fixture-message"),
      );
    },
  ],
  [
    "send batch",
    "cancel",
    async (remote, signal) => {
      const [item] = await remote.sendBatch(sender, [target], { ...message, signal });
      assert.ok(item?.ok === false);
      assertSend(item.error, "unconfirmed", /Cancelled/u);
    },
  ],
] as const satisfies ReadonlyArray<
  readonly [
    string,
    "cancel" | "timeout",
    (remote: RemoteDevices, signal: AbortSignal) => Promise<void>,
  ]
>;

for (const [action, stop, run] of cases) {
  await test(`${action} reaps a stalled SSH helper before settling on ${stop}`, async (t) => {
    using fixture = mkdtempDisposableSync(
      join(process.platform === "android" ? tmpdir() : "/tmp", "ic-"),
    );
    const ready = join(fixture.path, "ready");
    const beforeHandoff = action === "send before handoff";
    const previousPath = text(process.env["PATH"]);
    process.env["PATH"] = fixture.path;
    t.after(() => {
      process.env["PATH"] = previousPath;
    });
    writeFileSync(
      join(fixture.path, "ssh"),
      `#!${process.execPath}
const { renameSync, writeFileSync } = require("node:fs");
const ready = ${JSON.stringify(ready)};
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 5_000);
function mark(request) {
  writeFileSync(ready + ".tmp", JSON.stringify({ pid: process.pid, args: process.argv.slice(2), request }));
  renameSync(ready + ".tmp", ready);
}
if (${beforeHandoff}) {
  mark(null);
} else {
  process.stdout.write("\\n");
  let input = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => input += chunk);
  process.stdin.once("end", () => mark(JSON.parse(input)));
}
`,
      { mode: 0o700 },
    );

    const caller = new AbortController();
    const deadline = new AbortController();
    const timer = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const remote = new RemoteDevices({ device: "home", otherDevices: ["peer"] }, false);
    const outcome = run(remote, caller.signal).catch((error: unknown) => error);
    let pid: number | undefined;
    try {
      await waitFor(() => existsSync(ready), "synthetic SSH reached the intended handoff phase");
      const marker = record(readJson(ready));
      const helperPid = numberValue(marker["pid"]);
      assert.ok(Number.isSafeInteger(helperPid) && helperPid > 1 && helperPid !== process.pid);
      pid = helperPid;
      process.kill(pid, 0);
      if (beforeHandoff) {
        assert.equal(marker["request"], null);
      } else {
        const command = action.endsWith("batch") ? "batch" : action;
        assert.equal(record(marker["request"])["command"], command);
      }
      if (action === "leads") {
        const args = marker["args"];
        assert.ok(Array.isArray(args));
        assert.deepEqual(args.slice(0, -2).map(text), [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "-S",
          "none",
          "-o",
          "ControlMaster=no",
          "-o",
          "ServerAliveInterval=0",
          "-o",
          "TCPKeepAlive=no",
        ]);
      }
      if (stop === "timeout") {
        deadline.abort(new DOMException("SSH deadline elapsed", "TimeoutError"));
      }
      // A caller abort during shutdown must not mask a deadline that already fired.
      caller.abort();
      const result = await outcome;
      assert.throws(
        () => process.kill(helperPid, 0),
        { code: "ESRCH" },
        "the operation settled while its SSH helper was still alive",
      );
      pid = undefined;
      assert.equal(result, undefined);
      assert.deepEqual(
        timer.mock.calls.map(({ arguments: args }) => args),
        [[30_000]],
      );
    } finally {
      caller.abort();
      if (pid !== undefined) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
        }
      }
      await outcome;
    }
  });
}
