import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "./agent-launch.ts";

export function fixture(t: TestContext): {
  agentDir: string;
  base: string;
  cwd: string;
  launch: Launch;
  runDir: string;
} {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "child-parking-")));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const cwd = path.join(agentDir, "worktree");
  const base = ownerDirectory(agentDir, "parent");
  const runDir = path.join(base, "run");
  fs.mkdirSync(cwd);
  fs.mkdirSync(runDir, { recursive: true });
  const launch = { ...usageLaunch(path.join(runDir, "child.jsonl")), agentDir, cwd };
  return { agentDir, base, cwd, launch, runDir };
}

export function parkedFixture(
  dir: string,
  launch: Launch,
  { bytes = 4096, ageMs = 0, settled = true, malformedResult = false } = {},
): { authority: string; state: string; token: string } {
  const token = "parked-generation";
  const authority = path.join(dir, "parked.json");
  const state = path.join(dir, `working-${token}.json`);
  const now = Date.now();
  // Maintenance uses snapshot metadata; it must not load this payload.
  fs.writeFileSync(state, Buffer.alloc(bytes));
  fs.utimesSync(state, now / 1000, (now - ageMs) / 1000);
  write(authority, {
    token,
    cwd: launch.cwd,
    state,
    digest: "digest",
    sessionId: launch.sessionId,
    leafId: null,
  });
  write(path.join(dir, "launch.json"), launch);
  if (malformedResult) {
    write(path.join(dir, "result.json"), {});
  } else if (settled) {
    write(path.join(dir, "result.json"), {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: now,
    });
  }
  return { authority, state, token };
}
