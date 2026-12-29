import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import type { BranchReports } from "../../src/agent/reports.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { renderInspection, renderUnhandled } from "../../src/agent/view.ts";
import { usageLaunch } from "../support/agent-launch.ts";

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
  "inspection preserves all Overseer findings, changed files, and intended diff command within the header budget",
  (t) => {
    const base = tempBase(t);
    const id = "paused-run";
    const launch = savedLaunch(base, id);
    const dir = runDirectory(base, id);
    write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: id });
    const changedFiles = Array.from(
      { length: 15 },
      (_, index) =>
        `src/very/long/directory/name/for/changed/file/path/segment-${index}/nested/subdir/more-segments-past-160-chars/${"deep/".repeat(12)}file-${index}.ts`,
    );
    assert.ok((changedFiles[0]?.length ?? 0) > 160);
    const longWhy = `finding detail ${"x".repeat(540)}`;
    assert.ok(longWhy.length > 512);
    const command = `git -c core.quotePath=false diff --no-ext-diff --no-color ${Array.from(
      { length: 12 },
      (_, index) => `':(top,literal)src/very/long/path/component-${index}/file-${index}.ts'`,
    ).join(" ")}`;
    assert.ok(command.length > 512);
    const checkpoint = {
      id: "esc-diff",
      runId: id,
      owner: "parent",
      at: 1000,
      pauseNumber: 1,
      kind: "final_diff",
      summary: "Review the full change",
      findings: Array.from({ length: 12 }, (_, index) => ({
        kind: "bug",
        file: `src/file-${index}.ts`,
        excerpt: `excerpt ${index}`,
        why: index === 0 ? longWhy : `finding ${index}`,
        blocking: true,
      })),
      changedFiles,
      diffExcerpt: "",
      diffDigest: "digest",
      since: "launch",
      intendedDiffCommand: command,
    };
    write(path.join(dir, "escalation.json"), checkpoint);
    const reply = renderInspection(base, launch);
    const text = reply.content[0]?.text ?? "";
    assert.doesNotMatch(text, /more evidence lines|\(\+\d+ more\)/u);
    assert.ok(text.includes(longWhy), "evidence lines past 512 characters stay verbatim");
    for (let index = 0; index < 12; index += 1) {
      assert.ok(
        text.includes(`src/file-${index}.ts: "excerpt ${index}"`),
        `finding ${index} must be preserved within the 16 KiB header budget`,
      );
    }
    assert.ok(
      text.includes(`Full intended change for these findings: ${command}`),
      "the full intended diff command stays verbatim",
    );
    for (const file of changedFiles) {
      assert.ok(text.includes(file), `changed file ${file} must stay verbatim`);
    }

    write(path.join(dir, "escalation.json"), {
      ...checkpoint,
      changedFiles: Array.from(
        { length: 360 },
        (_, index) => `src/${"deep/".repeat(10)}${index}.ts`,
      ),
    });
    const large = renderInspection(base, launch).content[0]?.text ?? "";
    assert.match(large, /Metadata shortened/);
    const header = Buffer.from(large)
      .subarray(0, 16 * 1024)
      .toString();
    assert.ok(header.includes(`Cwd: ${base}`));
    assert.ok(header.includes(`Native journal: ${launch.sessionFile}`));
    assert.ok(header.includes(`Launch file: ${path.join(dir, "launch.json")}`));
    assert.ok(header.includes(`Full intended change for these findings: ${command}`));
  },
);
