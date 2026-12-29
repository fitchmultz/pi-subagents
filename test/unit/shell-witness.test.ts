import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ownIdentity, shells } from "../../src/agent/process.ts";
import { shellCommand } from "../../src/agent/shell-command.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";

async function leader(t: TestContext) {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.stdin.end();
    await exited;
  });
  await once(child, "spawn");
  assert.ok(child.pid !== undefined);
  const birth = ownIdentity(child.pid);
  assert.notEqual(birth.identity, "unverified");
  return { birth, child, exited };
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "shell-witness-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = usageLaunch(path.join(root, "child.jsonl"));
  const base = path.join(root, launch.owner);
  const dir = path.join(base, launch.id);
  write(path.join(dir, "launch.json"), launch);
  return { root, launch, base, dir };
}

nodeTest(
  "Darwin registers only the calling shell with a live matching actor and a cold-verifiable birth",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { dir } = fixture(t);
    const actor = fileURLToPath(new URL("../fixtures/darwin-shell-actor.mjs", import.meta.url));
    const child = spawn(process.execPath, [actor, dir, randomUUID()], {
      detached: true,
      stdio: "inherit",
    });
    assert.deepEqual(await once(child, "exit"), [0, null]);
  },
);

nodeTest(
  "native Node registration observes one shell group birth and fences its actor twice",
  { skip: process.platform === "darwin" },
  async (t) => {
    const { birth } = await leader(t);
    const { dir, launch, base } = fixture(t);
    const token = randomUUID();
    write(path.join(dir, "actor.lock", "process.json"), { ...birth, token });
    const trace = new URL("../fixtures/shell-observations.mjs", import.meta.url);
    const run = (detached: boolean) =>
      spawn("bash", ["-c", shellCommand(":", dir, token)], {
        detached,
        env: { ...process.env, NODE_OPTIONS: `--import=${trace.href}` },
        stdio: "ignore",
      });
    const shell = run(true);
    assert.deepEqual(await once(shell, "exit"), [0, null]);
    assert.deepEqual(
      shells(base, launch, token).map(({ pid }) => pid),
      [shell.pid],
    );
    const ps = (pid: number | undefined, fields: readonly string[]) => [
      "-p",
      String(pid),
      ...fields.flatMap((field) => ["-o", field]),
    ];
    let expectedObservations: { ps: string[][]; statReads: number };
    if (process.platform === "linux") {
      expectedObservations = { ps: [], statReads: 3 };
    } else {
      expectedObservations = {
        ps: [
          ps(shell.pid, ["lstart=", "pgid="]),
          ps(birth.pid, ["state=", "lstart=", "pgid="]),
          ps(birth.pid, ["state=", "lstart=", "pgid="]),
        ],
        statReads: 0,
      };
    }
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "observations.json"), "utf8")),
      expectedObservations,
    );
    assert.deepEqual(await once(run(false), "exit"), [125, null]);
    assert.equal(shells(base, launch, token).length, 1, "a non-leader cannot publish a witness");
  },
);

nodeTest("maintenance prunes only dead publications of closed generations", async (t) => {
  const live = await leader(t);
  const dead = await leader(t);
  dead.child.stdin.end();
  await dead.exited;
  const { root, dir } = fixture(t);
  const active = randomUUID();
  write(path.join(dir, "actor.lock", "process.json"), { ...live.birth, token: active });
  const closed = randomUUID();
  const ledger = (token: string) => path.join(dir, "shells", token);
  const entry = (token: string) => path.join(ledger(token), `${randomUUID()}.json`);
  const activeFile = entry(active);
  write(activeFile, { ...dead.birth, token: active }, true);
  const empty = randomUUID();
  const symlink = entry(empty);
  const data = `${symlink}.${randomUUID()}.data`;
  write(data, { ...dead.birth, token: empty });
  fs.symlinkSync(path.basename(data), symlink);
  const witness = (record: unknown) => {
    const file = entry(closed);
    write(file, record, true);
    return file;
  };
  const deadRecord = { ...dead.birth, token: closed };
  const gone = witness(deadRecord);
  const changed = {
    ...live.birth,
    identity:
      process.platform === "linux"
        ? live.birth.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) + 1n))
        : live.birth.identity.replace(/\d{4} (\d+)$/, "2000 $1"),
    token: closed,
  };
  const reused = witness(changed);
  fs.utimesSync(reused, 1, 1);
  const pending = entry(closed);
  const pendingData = `${pending}.${randomUUID()}.data`;
  write(pendingData, deadRecord);
  if (process.platform !== "android") {
    // Hard-link publication between link() and unlink(); Termux uses the private data file alone.
    fs.linkSync(pendingData, pending);
  }
  const foreignLink = entry(closed);
  fs.symlinkSync(activeFile, foreignLink);
  const retained = [
    activeFile,
    ...(process.platform === "android" ? [] : [pending]),
    pendingData,
    foreignLink,
    witness({ ...live.birth, token: closed }),
    witness({ ...deadRecord, token: active }),
    witness({ ...deadRecord, identity: "not a native birth" }),
    witness({ pid: dead.birth.pid }),
    witness({ ...changed, identity: "unverified" }),
  ];
  if (process.platform === "darwin") {
    retained.push(witness(changed)); // Same live PID, but no later-than-publication proof.
  }
  const cli = fileURLToPath(new URL("../../dist/agent/prune-dead-witnesses.js", import.meta.url));
  const run = (mode: string) =>
    execFileSync(process.execPath, [cli, "--root", root, mode], { encoding: "utf8" }).trim();
  const count = process.platform === "android" ? 2 : 3;
  assert.equal(
    run("--dry-run"),
    `Would prune ${count} dead shell witnesses.\nWould prune 0 parking snapshots.`,
  );
  assert.ok([gone, reused, symlink, data, ...retained].every((file) => fs.existsSync(file)));
  assert.equal(
    run("--apply"),
    `Pruned ${count} dead shell witnesses.\nPruned 0 parking snapshots.`,
  );
  assert.equal(fs.existsSync(gone), false);
  assert.equal(
    fs.existsSync(ledger(empty)),
    false,
    "the private backing file and empty directory are gone",
  );
  assert.equal(fs.existsSync(reused), process.platform === "android");
  assert.ok(retained.every((file) => fs.existsSync(file)));
  assert.equal(run("--apply"), "Pruned 0 dead shell witnesses.\nPruned 0 parking snapshots.");
});
