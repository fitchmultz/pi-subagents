import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { collectSubagentSessionUsage } from "../../src/agent/session-usage.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  assistantUsageEntry as assistantEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal as writeJournal,
} from "../support/usage-journal-fixture.ts";

await test("bills only verified adoptions and retains extended usage counters", async (t) => {
  const base = usageTempDir(t);
  const adoptBase = path.join(base, "adopted");
  const adoptOwner = "owner-adopt";
  const externalDir = path.join(base, "external-journals");
  fs.mkdirSync(externalDir, { recursive: true });
  const verifiedExternal = path.join(externalDir, "verified.jsonl");
  const unverifiedExternal = path.join(externalDir, "unverified.jsonl");
  const malformedModality = { text: 50, audio: 10, ["__proto__"]: 999, bogus: 123 };
  writeJournal(verifiedExternal, [
    { type: "session", version: 3, id: "adopted-sess" },
    assistantEntry("ad1", {
      ...makeUsage({ cost: { total: 0.65 } }),
      cacheWrite12h: 120,
      inputTokensByModality: { text: 100, image: 40 },
    }),
    assistantEntry("ad2", {
      ...makeUsage({ cost: { total: 0.35 } }),
      cacheWrite12h: 80,
      inputTokensByModality: malformedModality,
    }),
  ]);
  writeJournal(unverifiedExternal, [
    { type: "session", version: 3, id: "unverified-sess" },
    assistantEntry("unv1", makeUsage({ cost: { total: 99.0 } })),
  ]);
  const adoptedDir = runDirectory(adoptBase, "run-adopted");
  write(path.join(adoptedDir, "launch.json"), {
    ...usageLaunch(verifiedExternal),
    id: "run-adopted",
    rootId: "run-adopted",
    owner: adoptOwner,
    predecessor: "old-predecessor",
    sessionId: "adopted-sess",
  });
  write(path.join(adoptBase, "legacy-old-predecessor.json"), { id: "run-adopted" });
  const unverifiedDir = runDirectory(adoptBase, "run-unverified");
  write(path.join(unverifiedDir, "launch.json"), {
    ...usageLaunch(unverifiedExternal),
    id: "run-unverified",
    rootId: "run-unverified",
    owner: adoptOwner,
    predecessor: "missing-link",
    sessionId: "unverified-sess",
  });
  const adoptRes = await collectSubagentSessionUsage({ base: adoptBase, owner: adoptOwner });
  const [adoptRow] = adoptRes.sources[0]?.rows ?? [];
  assert.ok(adoptRow !== undefined);
  assert.ok(Math.abs(adoptRow.usage.cost.total - 1.0) < 1e-9);
  assert.equal(adoptRow.usage.cacheWrite12h, 200);
  assert.deepEqual(adoptRow.usage.inputTokensByModality, { text: 150, image: 40, audio: 10 });

  // Once legacy-<pred>.json and successor.json appear for a previously unverified dir,
  // the negative cache is invalidated and its external journal spend is picked up.
  write(path.join(adoptBase, "legacy-missing-link.json"), { id: "run-unverified" });
  write(path.join(unverifiedDir, "successor.json"), { id: "run-unverified-next" });
  const adoptAfter = await collectSubagentSessionUsage({ base: adoptBase, owner: adoptOwner });
  assert.ok(Math.abs((adoptAfter.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 100.0) < 1e-9);

  // Malformed adoption predecessor (e.g. "old.id") is isolated as partial/unreadable without
  // aborting sibling runs' spend.
  const badAdoptDir = runDirectory(adoptBase, "run-bad-predecessor");
  write(path.join(badAdoptDir, "launch.json"), {
    ...usageLaunch(unverifiedExternal),
    id: "run-bad-predecessor",
    rootId: "run-bad-predecessor",
    owner: adoptOwner,
    predecessor: "old.id",
    sessionId: "bad-predecessor-sess",
  });
  const adoptWithMalformed = await collectSubagentSessionUsage({
    base: adoptBase,
    owner: adoptOwner,
  });
  const [badAdoptSource] = adoptWithMalformed.sources;
  assert.ok(badAdoptSource !== undefined);
  assert.equal(badAdoptSource.partial, true);
  assert.match(badAdoptSource.note ?? "", /1 unreadable/);
  assert.ok(Math.abs((badAdoptSource.rows[0]?.usage.cost.total ?? 0) - 100.0) < 1e-9);
});
