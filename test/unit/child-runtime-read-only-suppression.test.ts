import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import { read } from "../../src/agent/storage.ts";
import {
  EDIT_SCHEMA_TOOLS,
  SUPPRESSED_FILE,
  isParkable,
  openChild,
  park,
  readDeclared,
  readToolResults,
  suppressedSchema,
} from "../support/child-runtime-read-only.ts";

nodeTest(
  "fresh readOnly child omits edit-extension schemas and hot promotion/demotion toggles them cleanly",
  async (t) => {
    const child = await openChild(t, { readOnly: true });
    await child.session.prompt("turn 1 read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable");
    child.setReadOnly(true);
    await child.session.prompt("turn 3 demoted read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 4 promoted again");

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 4);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turns[0]?.includes(tool), false, `turn 1 (readOnly) must omit ${tool}`);
      assert.equal(turns[1]?.includes(tool), true, `turn 2 (promoted) must restore ${tool}`);
      assert.equal(turns[2]?.includes(tool), false, `turn 3 (demoted) must omit ${tool}`);
      assert.equal(turns[3]?.includes(tool), true, `turn 4 (re-promoted) must restore ${tool}`);
    }
  },
);

nodeTest(
  "repeated writable turns skip marker reads and removal until suppression occurs",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, SUPPRESSED_FILE);
    const readSpy = t.mock.method(fs, "openSync");
    const rmSpy = t.mock.method(fs, "rmSync");
    syncBuiltinESMExports();
    const markerCalls = (calls: readonly { readonly arguments: readonly unknown[] }[]) =>
      calls.filter((call) => String(call.arguments[0]) === marker).length;
    try {
      const child = await openChild(t, { readOnly: false, root });
      assert.equal(
        markerCalls(readSpy.mock.calls),
        1,
        "initial writable reconciliation reads marker once",
      );
      assert.equal(markerCalls(rmSpy.mock.calls), 0, "missing marker is not removed");

      await child.session.prompt("turn 1 writable");
      await child.session.prompt("turn 2 writable");
      assert.equal(markerCalls(readSpy.mock.calls), 1, "ordinary writable turns skip marker reads");
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        0,
        "ordinary writable turns skip marker removals",
      );

      child.setReadOnly(true);
      await child.session.prompt("turn 3 read-only");
      assert.equal(fs.existsSync(marker), true);
      const readsBeforePromotion = markerCalls(readSpy.mock.calls);
      const removalsBeforePromotion = markerCalls(rmSpy.mock.calls);
      child.setReadOnly(false);
      await child.session.prompt("turn 4 promoted writable");
      assert.equal(
        markerCalls(readSpy.mock.calls),
        readsBeforePromotion + 1,
        "promotion reads the marker once",
      );
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        removalsBeforePromotion + 1,
        "promotion removes the existing marker once",
      );
      assert.equal(fs.existsSync(marker), false);

      await child.session.prompt("turn 5 writable after restoration");
      assert.equal(
        markerCalls(readSpy.mock.calls),
        readsBeforePromotion + 1,
        "writable turns after restoration skip marker reads",
      );
      assert.equal(
        markerCalls(rmSpy.mock.calls),
        removalsBeforePromotion + 1,
        "writable turns after restoration skip marker removals",
      );
    } finally {
      readSpy.mock.restore();
      rmSpy.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

for (const tool of EDIT_SCHEMA_TOOLS) {
  nodeTest(`forced ${tool} call reports read-only instead of missing tool`, async (t) => {
    const child = await openChild(t, { readOnly: true });
    await child.session.prompt(`FORCE_READ_ONLY_EDIT_${tool}`);
    const results = readToolResults(child.logFile);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.ok(result !== undefined);
    assert.match(result, /read-only.*file-editing tools are disabled/);
    assert.doesNotMatch(result, /not found/);
    if (tool === "write") {
      assert.equal(fs.existsSync(path.join(child.root, "cwd", "src", "blocked.ts")), false);
    }
  });
}

nodeTest(
  "intentionally deactivated edit tools stay deactivated across writable resumes and readOnly round-trips",
  async (t) => {
    const child = await openChild(t, { readOnly: false });
    child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await child.session.prompt("turn 1 writable with apply_patch deactivated");
    await child.session.prompt("turn 2 writable resume");
    child.setReadOnly(true);
    await child.session.prompt("turn 3 demoted read-only");
    assert.deepEqual(
      read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema),
      { tools: ["edit", "replace_text", "write", "write_files"], inactive: ["apply_patch"] },
      "persisted metadata must record only tools readOnly actually suppressed",
    );
    child.setReadOnly(false);
    await child.session.prompt("turn 4 promoted back writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 4);
    const [turn0, turn1, turn2, turn3] = turns;
    assert.ok(turn0 && turn1 && turn2 && turn3);
    assert.equal(turn0.includes("apply_patch"), false);
    assert.equal(turn0.includes("replace_text"), true);
    assert.equal(turn0.includes("write_files"), true);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "writable resume must not re-add intentionally deactivated apply_patch",
    );
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn2.includes(tool), false, `turn 3 (readOnly) must omit ${tool}`);
    }
    assert.equal(
      turn3.includes("apply_patch"),
      false,
      "readOnly round-trip must preserve prior intentional deactivation of apply_patch",
    );
    assert.equal(turn3.includes("replace_text"), true);
    assert.equal(turn3.includes("write_files"), true);
  },
);

nodeTest(
  "saved-state resume preserves deactivated edit tools when writable and restores only readOnly-suppressed tools",
  async (t) => {
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await first.session.prompt("writable with apply_patch disabled");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    // (a) Saved writable resume keeps apply_patch deactivated.
    const savedWritable = await park(first);
    const resumedWritable = await openChild(t, {
      readOnly: false,
      saved: savedWritable,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(first.session) ? {} : { deactivateBeforeStart: ["apply_patch"] }),
    });
    await resumedWritable.session.prompt("resumed writable");

    // (b) Demote to readOnly (suppressing only replace_text and write_files), park, then resume writable.
    resumedWritable.setReadOnly(true);
    await resumedWritable.session.prompt("demoted read-only before park");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    const savedReadOnly = await park(resumedWritable);
    const promoted = await openChild(t, {
      readOnly: false,
      saved: savedReadOnly,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(resumedWritable.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await promoted.session.prompt("promoted writable from saved read-only");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 4);
    const [, turn1, turn2, turn3] = turns;
    assert.ok(turn1 && turn2 && turn3);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "saved writable resume keeps apply_patch off",
    );
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn2.includes(tool), false, `readOnly before park must omit ${tool}`);
    }
    assert.equal(
      turn3.includes("apply_patch"),
      false,
      "saved promotion must not re-add apply_patch that was disabled before readOnly",
    );
    assert.equal(turn3.includes("replace_text"), true, "saved promotion must restore replace_text");
    assert.equal(turn3.includes("write_files"), true, "saved promotion must restore write_files");
  },
);

nodeTest(
  "reopening a parked readOnly child as readOnly carries forward suppressed tools until promotion",
  async (t) => {
    const first = await openChild(t, { readOnly: true });
    await first.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    const savedFirst = await park(first);
    const reopenedReadOnly = await openChild(t, {
      readOnly: true,
      saved: savedFirst,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(first.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await reopenedReadOnly.session.prompt("turn 2 reopened read-only");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    const savedSecond = await park(reopenedReadOnly);
    const promoted = await openChild(t, {
      readOnly: false,
      saved: savedSecond,
      root: first.root,
      sessionFile: first.sessionFile,
      ...(isParkable(reopenedReadOnly.session) ? {} : { deactivateBeforeStart: EDIT_SCHEMA_TOOLS }),
    });
    await promoted.session.prompt("turn 3 promoted writable");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 3);
    const [turn0, turn1, turn2] = turns;
    assert.ok(turn0 && turn1 && turn2);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn0.includes(tool), false);
      assert.equal(turn1.includes(tool), false);
      assert.equal(turn2.includes(tool), true, `reopened readOnly promotion must restore ${tool}`);
    }
  },
);

nodeTest(
  "explicitly activated defaultActive: false edit tools are preserved across readOnly demotion and promotion",
  async (t) => {
    const child = await openChild(t, { readOnly: false, defaultActiveFalse: ["apply_patch"] });
    child.pi.setActiveTools([...new Set([...child.pi.getActiveTools(), "apply_patch"])]);
    await child.session.prompt("turn 1 writable with opt-in apply_patch enabled");
    child.setReadOnly(true);
    await child.session.prompt("turn 2 demoted read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 3 promoted writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 3);
    const [turn0, turn1, turn2] = turns;
    assert.ok(turn0 && turn1 && turn2);
    assert.equal(turn0.includes("apply_patch"), true);
    assert.equal(turn1.includes("apply_patch"), false);
    assert.equal(turn2.includes("apply_patch"), true, "opt-in apply_patch must be restored");
  },
);

nodeTest(
  "journal-only reopen without workingSession keeps explicitly disabled tools disabled across demotion and promotion",
  async (t) => {
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    await first.session.prompt("turn 1 writable with apply_patch disabled");

    const demoted = await openChild(t, {
      readOnly: true,
      root: first.root,
      sessionFile: first.sessionFile,
    });
    await demoted.session.prompt("turn 2 journal-only read-only reopen");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });

    const promoted = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
    });
    await promoted.session.prompt("turn 3 journal-only writable promotion");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 3);
    const [, turn1, turn2] = turns;
    assert.ok(turn1 && turn2);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn1.includes(tool), false, `readOnly reopen must omit ${tool}`);
    }
    assert.equal(
      turn2.includes("apply_patch"),
      false,
      "journal-only promotion must keep apply_patch disabled",
    );
    assert.equal(turn2.includes("edit"), true);
    assert.equal(turn2.includes("write"), true);
    assert.equal(turn2.includes("replace_text"), true);
    assert.equal(turn2.includes("write_files"), true);
  },
);
