import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import type { BranchReports } from "../../src/agent/reports.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { renderInspection, renderInventory, renderUnhandled } from "../../src/agent/view.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records } from "../support/assertions.ts";

function tempBase(t: TestContext): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "view-bounds-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

function savedLaunch(base: string, id: string): Launch {
  const dir = path.join(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const launch: Launch = {
    ...usageLaunch(path.join(dir, "child.jsonl")),
    id,
    rootId: id,
    owner: "parent",
    cwd: base,
  };
  write(path.join(dir, "launch.json"), launch);
  return launch;
}

nodeTest("unhandled offset past the end reports no reports at that offset and resets", () => {
  const reports: BranchReports = new Map([
    ["run-1", { id: "run-1", status: "completed", name: "worker" }],
  ]);
  const reply = renderUnhandled(reports, 50);
  const text = reply.content[0]?.text ?? "";
  assert.match(text, /No unhandled child reports at offset 50; 1 outstanding\./);
  assert.match(text, /Next: agent_runs unhandled offset=0/);
  assert.deepEqual(reply.details, { runs: [], offset: 50, nextOffset: undefined, total: 1 });
});

nodeTest(
  "inspection keeps errors and wake failures that fit the header budget and bounds only whole-header overflow",
  (t) => {
    const base = tempBase(t);
    const id = "failed-run";
    const launch = savedLaunch(base, id);
    const dir = runDirectory(base, id);
    fs.writeFileSync(path.join(dir, "output.txt"), "failed output");
    const errorDetail = `failure details ${"e".repeat(3000)} error tail`;
    const wakeReason = `wake reason ${"r".repeat(1200)} reason tail`;
    write(path.join(dir, "result.json"), {
      id,
      owner: "parent",
      status: "failed",
      endedAt: Date.now(),
      error: `first line\n${errorDetail}`,
    });
    write(path.join(dir, "wake-failure.json"), { at: 500, reason: wakeReason });
    const reply = renderInspection(base, launch);
    const text = reply.content[0]?.text ?? "";
    assert.match(text, /: failed;/);
    assert.match(text, /^Error: first line failure details /m);
    assert.ok(
      text.includes(`Error: first line ${errorDetail}`),
      "error content that fits the header budget stays complete",
    );
    assert.ok(
      text.includes(
        `Last wake failure at 1970-01-01T00:00:00.500Z: ${wakeReason} Retained intercom messages may still arrive after a later wake.`,
      ),
      "wake failure reason stays complete within the header budget",
    );
    assert.doesNotMatch(text, /Metadata shortened/);
    assert.ok(text.includes(`Native journal: ${launch.sessionFile}`));
    assert.ok(text.includes(`Output file: ${path.join(dir, "output.txt")}`));
    assert.ok(text.includes(`Launch file: ${path.join(dir, "launch.json")}`));

    const insideHeader = "error-marker-inside-header";
    const beyondHeader = "error-tail-beyond-header";
    const overflowError = `overflow ${"e".repeat(4000)}${insideHeader}${"e".repeat(20_000)}${beyondHeader}`;
    fs.rmSync(path.join(dir, "wake-failure.json"));
    write(path.join(dir, "result.json"), {
      id,
      owner: "parent",
      status: "failed",
      endedAt: Date.now(),
      error: overflowError,
    });
    const large = renderInspection(base, launch).content[0]?.text ?? "";
    assert.match(large, /Metadata shortened/);
    assert.ok(!large.includes(beyondHeader));
    const header = Buffer.from(large)
      .subarray(0, 16 * 1024)
      .toString();
    assert.ok(header.includes(`Cwd: ${base}`));
    assert.ok(header.includes(`Native journal: ${launch.sessionFile}`));
    assert.ok(header.includes(`Output file: ${path.join(dir, "output.txt")}`));
    assert.ok(header.includes(`Launch file: ${path.join(dir, "launch.json")}`));
    assert.ok(
      header.includes(insideHeader),
      "whole-header overflow bounds content, not field caps",
    );
  },
);

nodeTest(
  "malformed optional command, admission and wake-failure files stay isolated while guidance caps to latest 20",
  async (t) => {
    const base = tempBase(t);
    const id = "healthy-run";
    const launch = savedLaunch(base, id);
    const dir = runDirectory(base, id);
    fs.mkdirSync(path.join(dir, "commands"), { recursive: true });
    fs.mkdirSync(path.join(dir, "admissions"), { recursive: true });
    write(path.join(dir, "result.json"), {
      id,
      owner: "parent",
      status: "completed",
      endedAt: 5000,
    });
    fs.writeFileSync(path.join(dir, "commands", "000-broken.json"), "{not-json");
    fs.writeFileSync(path.join(dir, "wake-failure.json"), "{not-json");
    for (let i = 1; i <= 25; i += 1) {
      const cmdId = `steer-${String(i).padStart(2, "0")}`;
      write(path.join(dir, "commands", `${cmdId}.json`), {
        id: cmdId,
        runId: id,
        action: "steer",
        prompt: `note ${i}`,
        createdAt: i * 100 - 50,
      });
      if (i === 25) {
        fs.writeFileSync(path.join(dir, "admissions", `${cmdId}.json`), "{broken-admission");
      } else {
        write(path.join(dir, "admissions", `${cmdId}.json`), {
          id: cmdId,
          action: "steer",
          at: i * 100,
        });
      }
    }

    const listed = await renderInventory(base, [launch], undefined, {});
    const [row] = records(record(listed.details)["runs"]);
    assert.ok(row !== undefined);
    assert.equal(row["status"], "completed");
    assert.equal(row["lastWakeFailure"], undefined);
    const listGuidance = records(row["guidance"]);
    assert.equal(listGuidance.length, 20);
    const [degraded, secondGuidance] = listGuidance;
    assert.ok(degraded !== undefined && secondGuidance !== undefined);
    assert.equal(degraded["id"], "steer-25");
    assert.equal(degraded["state"], "pending");
    assert.equal(degraded["at"], 2450);
    assert.equal(secondGuidance["id"], "steer-24");
    assert.equal(secondGuidance["state"], "accepted");

    const inspected = renderInspection(base, launch);
    const inspectDetails = record(inspected.details);
    assert.equal(inspectDetails["status"], "completed");
    assert.equal(inspectDetails["lastWakeFailure"], undefined);
    assert.equal(records(inspectDetails["guidance"]).length, 20);
  },
);
