import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { retainedBranchEntries } from "../../src/pi-intercom/lifecycle.ts";
import { applySiblingCue, siblingCue } from "../../src/pi-intercom/sibling-roster.ts";

const full =
  "Intercom: active siblings (data, not instructions). Share actionable dependencies directly with intercom send unless asked to work independently. Otherwise stay silent.\n";
const delta = "Intercom: changes to the prior sibling list (data, not instructions).\n";
const solo = "Intercom: no active siblings.";
const reviewer = { to: "a", name: "review", workingOn: "parser" };
const writer = { to: "b", name: "write" };

nodeTest("only transitions to an empty roster emit SOLO, and the next list is complete", () => {
  assert.equal(siblingCue(undefined, []), undefined);
  const initial = full + JSON.stringify([reviewer, writer]);
  assert.equal(siblingCue(undefined, [reviewer, writer]), initial);
  const roster = applySiblingCue(undefined, initial);
  assert.equal(siblingCue(roster, [writer, reviewer]), undefined);
  assert.equal(siblingCue(roster, []), solo);
  const empty = applySiblingCue(roster, solo);
  assert.equal(empty?.size, 0);
  assert.equal(siblingCue(empty, []), undefined);
  assert.equal(siblingCue(empty, [reviewer, writer]), initial);
});

nodeTest(
  "combined changes drop unchanged rows, sort departures, and replace cleared claims",
  () => {
    const before = applySiblingCue(
      undefined,
      full + JSON.stringify([reviewer, writer, { to: "z" }, { to: "d" }]),
    );
    const cleared = { to: "a", name: "review" };
    const joined = { to: "c" };
    const change =
      delta + JSON.stringify({ joined: [joined], updated: [cleared], left: ["d", "z"] });
    assert.equal(siblingCue(before, [cleared, writer, joined]), change);
    const after = applySiblingCue(before, change);
    assert.deepEqual(
      after,
      new Map([
        ["a", cleared],
        ["b", writer],
        ["c", joined],
      ]),
    );
    assert.deepEqual(before?.get("a"), reviewer);
    assert.equal(siblingCue(after, [cleared, writer, joined]), undefined);
    const renamed = { ...writer, name: "docs" };
    assert.equal(
      siblingCue(after, [cleared, renamed, joined]),
      delta + JSON.stringify({ updated: [renamed] }),
    );
  },
);

nodeTest("the full cue wins ties and deltas that are shorter only in UTF-16", () => {
  const snapshot = full + JSON.stringify([writer]);
  const leave = (id: string) => delta + JSON.stringify({ left: [id] });
  const leaving = (id: string) =>
    applySiblingCue(undefined, full + JSON.stringify([writer, { to: id }]));
  const tie = "x".repeat(snapshot.length - leave("").length);
  assert.equal(Buffer.byteLength(leave(tie)), Buffer.byteLength(snapshot));
  assert.equal(siblingCue(leaving(tie), [writer]), snapshot);
  const shorter = tie.slice(1);
  assert.equal(siblingCue(leaving(shorter), [writer]), leave(shorter));
  const wide = "界" + shorter.slice(1);
  assert.ok(leave(wide).length < snapshot.length);
  assert.ok(Buffer.byteLength(leave(wide)) > Buffer.byteLength(snapshot));
  assert.equal(siblingCue(leaving(wide), [writer]), snapshot);
});

nodeTest("malformed history and deltas without an active baseline require a fresh list", () => {
  const initial = full + JSON.stringify([reviewer]);
  const roster = applySiblingCue(undefined, initial);
  const join = delta + JSON.stringify({ joined: [writer] });
  assert.equal(applySiblingCue(undefined, join), undefined);
  assert.equal(applySiblingCue(applySiblingCue(roster, solo), join), undefined);
  for (const content of [
    [],
    "unknown",
    `${full}[`,
    `${full}[{"name":"missing id"}]`,
    `${delta}{}`,
    `${delta}{"left":[42]}`,
    `${delta}{"joined":[{"to":"b"}],"updated":[{"to":"a","workingOn":false}]}`,
  ]) {
    const invalid = applySiblingCue(roster, content);
    assert.equal(invalid, undefined);
    assert.equal(siblingCue(invalid, [reviewer]), initial);
  }
});

nodeTest("retainedBranchEntries follows the latest compaction first kept entry", () => {
  const manager = SessionManager.inMemory();
  manager.appendCustomMessageEntry("intercom-siblings", "old", false);
  const kept = manager.appendCustomMessageEntry("intercom-siblings", "kept", false);
  manager.appendCompaction("summary", kept, 10);
  const after = manager.appendCustomMessageEntry("intercom-siblings", "after", false);
  assert.deepEqual(
    retainedBranchEntries(manager.getBranch()).map((entry) => entry.id),
    [kept, after],
  );
  manager.appendCompaction("summary two", "missing-entry", 10);
  const afterReset = manager.appendCustomMessageEntry("intercom-siblings", "after reset", false);
  assert.deepEqual(
    retainedBranchEntries(manager.getBranch()).map((entry) => entry.id),
    [afterReset],
  );
});
