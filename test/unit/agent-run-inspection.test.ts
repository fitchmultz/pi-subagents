import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { deliver, notifications } from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { runDirectory, successor, write } from "../../src/agent/storage.ts";
import { renderInspection, renderInventory, renderReceipt } from "../../src/agent/view.ts";
import { isRecord, recordAt } from "../../src/shared/unknown.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

function makeLaunch(base: string, owner: string, id: string, cwd: string): Launch {
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, `${id}.jsonl`);
  if (!fs.existsSync(sessionFile)) {
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: `sess-${id}`, timestamp: new Date().toISOString(), cwd })}\n`,
    );
  }
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    agentDir: base,
    sdk: process.cwd(),
    entry: path.join(process.cwd(), "src", "index.ts"),
    cwd,
    trusted: true,
    sessionFile,
    sessionId: `sess-${id}`,
    prompt: "do work",
    context: "fresh",
    provider: "test-provider",
    model: "test-model",
    thinking: "high",
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch, true);
  return launch;
}

function writeResult(base: string, launch: Launch, status: Result["status"], error?: string): void {
  const dir = runDirectory(base, launch.id);
  fs.writeFileSync(path.join(dir, "output.txt"), status === "completed" ? "done" : "failed");
  write(path.join(dir, "result.json"), {
    id: launch.id,
    owner: launch.owner,
    status,
    endedAt: Date.now(),
    ...(error !== undefined ? { error } : {}),
  });
}

nodeTest(
  "inspection budgets the whole response without losing a byte; stop never echoes output",
  (t) => {
    const base = testDirectory(t, "pages-");
    const launch = makeLaunch(base, "owner", "large", base);
    const file = path.join(runDirectory(base, launch.id), "output.txt");
    const output = "😀雪".repeat(39_000) + "\nshort".repeat(2_600);
    writeResult(base, launch, "completed");
    fs.writeFileSync(file, output);
    for (const length of [undefined, 51200]) {
      let offset = 0;
      const parts: string[] = [];
      while (offset < Buffer.byteLength(output)) {
        const page = renderInspection(base, launch, undefined, {
          offset,
          ...(length === undefined ? {} : { length }),
        });
        const text = page.content[0]?.text ?? "";
        assert.ok(Buffer.byteLength(text) <= 50 * 1024);
        assert.ok(text.split("\n").length <= 2000);
        const body = recordAt(page.details, "output");
        assert.ok(body && typeof body["text"] === "string" && body["text"].length > 0);
        assert.ok(text.includes(body["text"]));
        parts.push(body["text"]);
        offset += Buffer.byteLength(body["text"]);
        if (offset < Buffer.byteLength(output)) {
          assert.equal(body["nextOffset"], offset);
          assert.ok(text.endsWith(`offset=${offset}]`));
        } else {
          assert.equal(body["nextOffset"], undefined);
        }
      }
      assert.equal(parts.join("") === output, true);
    }
    const past = renderInspection(base, launch, undefined, { offset: 999999 });
    assert.equal(past.isError, false);
    assert.match(past.content[0]?.text ?? "", /288600 bytes.*0-288599/);
    const stop = renderReceipt(base, launch, undefined, {
      stopAcknowledged: false,
      note: "Already complete.",
    });
    assert.ok(Buffer.byteLength(JSON.stringify(stop)) < 4096);
    assert.doesNotMatch(JSON.stringify(stop), /😀/);
    writeResult(base, launch, "failed", "diagnostic\n".repeat(60_000));
    const failed = renderInspection(base, launch);
    assert.equal(failed.isError, false);
    const message = failed.content[0]?.text ?? "";
    assert.ok(Buffer.byteLength(message) <= 50 * 1024 && message.split("\n").length <= 2000);
    assert.match(message, /: failed;/);
    assert.ok(message.endsWith("\nfailed"));
  },
);

nodeTest(
  "inspection page offsets count file bytes, including malformed UTF-8 before a line cut",
  (t) => {
    const base = testDirectory(t, "raw-pages-");
    const launch = makeLaunch(base, "owner", "invalid", base);
    const file = path.join(runDirectory(base, launch.id), "output.txt");
    const raw = Buffer.concat([
      Buffer.from([0xff, 0x0a]),
      Buffer.from(Array.from({ length: 2600 }, (_, i) => `${i}\n`).join("")),
    ]);
    fs.writeFileSync(file, raw);
    const first = renderInspection(base, launch);
    const page = recordAt(first.details, "output");
    assert.ok(page && typeof page["text"] === "string" && typeof page["nextOffset"] === "number");
    assert.ok(page["nextOffset"] < raw.length);
    assert.equal(
      raw[page["nextOffset"] - 1],
      0x0a,
      "cursor immediately follows the actual newline",
    );
    assert.equal(page["text"], raw.subarray(0, page["nextOffset"]).toString("utf8"));
    const second = renderInspection(base, launch, undefined, { offset: page["nextOffset"] });
    const last = recordAt(second.details, "output");
    assert.ok(last && typeof last["text"] === "string");
    assert.equal(last["nextOffset"], undefined);
    assert.equal(page["text"] + last["text"], raw.toString("utf8"));

    // One malformed byte can consume three bytes in the model response.
    fs.writeFileSync(file, Buffer.alloc(40_000, 0xff));
    const expanded = renderInspection(base, launch);
    const invalid = recordAt(expanded.details, "output");
    assert.ok(invalid && typeof invalid["text"] === "string" && invalid["text"].length > 0);
    assert.equal(invalid["nextOffset"], invalid["text"].length);
    assert.ok(Buffer.byteLength(expanded.content[0]?.text ?? "") <= 50 * 1024);
  },
);

nodeTest("inspection inside the final UTF-8 character reports the valid range", (t) => {
  const base = testDirectory(t, "trailing-");
  const launch = makeLaunch(base, "owner", "emoji", base);
  fs.writeFileSync(path.join(runDirectory(base, launch.id), "output.txt"), "abc😀");
  const reply = renderInspection(base, launch, undefined, { offset: 6 });
  assert.equal(reply.isError, false);
  assert.match(reply.content[0]?.text ?? "", /7 bytes.*0-6/);
});

nodeTest(
  "agent_runs resolves canonical IDs and rejects ambiguous and short prefixes",
  async (t) => {
    const base = testDirectory(t, "run-ids-");
    const idA = "a1b2c3d4-1111-4111-8111-111111111111";
    const idB = "a1b2c3d4-2222-4222-8222-222222222222";
    const idC = "deadbeef-3333-4333-8333-333333333333";
    for (const id of [idA, idB, idC]) {
      makeLaunch(base, "owner", id, base);
    }
    const ownerCtx = {
      base,
      owner: "owner",
      shutdown: new AbortController().signal,
      ctx: undefined,
      report: () => undefined,
      scanCompletions: () => undefined,
    };
    const inspect = (id: string) => executeOwnerRuns(ownerCtx, { action: "inspect", id });
    for (const [query, expected] of [
      [idC, idC],
      [idC.toUpperCase(), idC],
      ["deadbeef", idC],
      ["DEADBEEF", idC],
      ["a1b2c3d4-1111", idA],
    ] as const) {
      const reply = await inspect(query);
      assert.match(reply.content[0]?.text ?? "", new RegExp(`Agent run ${expected}:`));
    }
    await assert.rejects(
      inspect("a1b2c3d4"),
      new RegExp(`Ambiguous run ID prefix "a1b2c3d4".*${idA}.*${idB}`),
    );
    await assert.rejects(inspect("deadbee"), /Missing saved launch/);
    await assert.rejects(inspect("not-a-hex"), /Missing saved launch/);
    await assert.rejects(
      executeOwnerRuns(ownerCtx, { action: "inspect", id: "deadbeef", offset: 8, endOffset: 8 }),
      /endOffset must be greater than offset/u,
    );
  },
);

nodeTest("inspection follows worker state while ignoring unlinked continuations", async (t) => {
  const base = testDirectory(t, "run-worker-");
  const launch = makeLaunch(base, "owner", "11223344-5566-4777-8888-9900aabbccdd", base);
  const dir = runDirectory(base, launch.id);
  const token = "owner-worker";
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token });

  function expectProcess(run: Launch, state: string, live: boolean, message: RegExp): void {
    const reply = renderInspection(base, run);
    const process = recordAt(reply.details, "process");
    assert.ok(process);
    assert.equal(process["state"], state);
    assert.equal(process["live"], live);
    assert.match(reply.content[0]?.text ?? "", message);
  }

  expectProcess(launch, "running", true, /running; admission pending; process live\./);
  writeResult(base, launch, "completed");
  expectProcess(
    launch,
    "idle (warm-resident)",
    true,
    /completed; admission pending; idle \(warm-resident\)\./,
  );

  const orphan: Launch = {
    ...launch,
    id: "22334455-6677-4888-9999-aabbccddeeff",
    predecessor: launch.id,
    createdAt: launch.createdAt + 1,
  };
  const orphanDir = runDirectory(base, orphan.id);
  fs.mkdirSync(orphanDir);
  write(path.join(orphanDir, "launch.json"), orphan, true);
  const inventory = await renderInventory(base, [launch, orphan], undefined, {});
  assert.ok(isRecord(inventory.details) && Array.isArray(inventory.details["runs"]));
  assert.ok(inventory.details["runs"].length > 0);
  for (const row of inventory.details["runs"]) {
    const process = recordAt(row, "process");
    assert.ok(process);
    assert.equal(process["live"], true);
    assert.equal(process["state"], "idle (warm-resident)");
  }

  const next = successor(base, launch, "follow up");
  assert.ok(next);
  expectProcess(launch, "running", true, /completed; admission pending; process live\./);
  expectProcess(next, "running", true, /process live\./);

  write(path.join(dir, `stopping-${token}.json`), { at: Date.now() });
  writeResult(base, next, "failed", "fatal provider error");
  expectProcess(next, "stopping", true, /failed; admission pending; process stopping\./);
  write(path.join(dir, `exit-${token}.json`), {
    pid: process.pid,
    code: 0,
    signal: null,
    at: Date.now(),
  });
  expectProcess(next, "exited", false, /failed; admission pending; process not observed live\./);
});

nodeTest("completion journals store the output once and retain the next byte cursor", (t) => {
  const base = testDirectory(t, "completion-page-");
  const sessionManager = SessionManager.create(base, base);
  const launch = makeLaunch(base, sessionManager.getSessionId(), "paged", base);
  writeResult(base, launch, "completed");
  const output = "only-once\n" + "雪".repeat(12000);
  fs.writeFileSync(path.join(runDirectory(base, launch.id), "output.txt"), output);
  const [notice] = notifications({ sessionManager }, base, launch.owner).notices;
  assert.ok(notice);
  const { customType, content, details } = notice.message;
  const id = sessionManager.appendCustomMessageEntry(customType, content, true, details);
  const entry = sessionManager.getEntry(id);
  assert.ok(entry?.type === "custom_message" && typeof entry.content === "string");
  assert.equal(JSON.stringify(entry).split("only-once").length, 2);
  const page = recordAt(entry.details, "page");
  assert.equal(page?.["offset"], 0);
  assert.equal(page["size"], Buffer.byteLength(output));
  assert.equal(page["nextOffset"], Buffer.byteLength(output));
  assert.equal(page["truncated"], false);
  assert.ok(entry.content.endsWith(output));
  assert.equal(notifications({ sessionManager }, base, launch.owner).notices.length, 0);
});

nodeTest("completion delivery steers the whole batch and wakes an idle main once", async (t) => {
  const base = testDirectory(t, "completion-batch-");
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  deferCleanup(t, native.dispose);
  const owner = native.session.sessionManager.getSessionId();
  for (const id of ["first", "second", "third"]) {
    writeResult(base, makeLaunch(base, owner, id, base), "completed");
  }

  const { notices } = notifications(native.context, base, owner);
  assert.equal(notices.length, 3);
  const intercept: typeof native.pi.sendMessage = () => undefined;
  const send = t.mock.method(native.pi, "sendMessage", intercept);
  for (const [idle, expectedTriggers] of [
    [false, [true, true, true]],
    [true, [false, false, true]],
  ] as const) {
    const ctx: ExtensionContext = { ...native.context, isIdle: () => idle };
    deliver(native.pi, ctx, notices);
    assert.deepEqual(
      send.mock.calls.map(({ arguments: [message, options] }) => ({
        type: message.customType,
        content: message.content,
        options,
      })),
      notices.map(({ message }, index) => ({
        type: "agent-completion",
        content: message.content,
        options: { triggerTurn: expectedTriggers[index], deliverAs: "steer" },
      })),
    );
    send.mock.resetCalls();
  }
});
