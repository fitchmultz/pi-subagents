import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import path from "node:path";
import { ownIdentity, verifyProcess } from "../../src/agent/process.ts";
import { shellCommand } from "../../src/agent/shell-command.ts";
import { write } from "../../src/agent/storage.ts";

const [dir, token] = process.argv.slice(2);
assert.ok(dir !== undefined && token !== undefined);
process.env.TZ = "UTC0";
const actor = { ...ownIdentity(), token, cwd: "a 'quoted' $cwd" };
const lock = path.join(dir, "actor.lock/process.json");
const ledger = path.join(dir, "shells", token);
write(lock, actor);

// Hold the real group leader across a cold reader's signal-authority check.
const ready = shellCommand('echo "$TZ"; read -r release', dir, token);
const shell = spawn("bash", ["-c", `export TZ=UTC+12\n${ready}`], {
  detached: true,
  stdio: ["pipe", "pipe", "inherit"],
});
const exited = once(shell, "exit");
try {
  const output = await Promise.race([once(shell.stdout, "data"), exited]);
  assert.deepEqual(output, [Buffer.from("UTC+12\n")]);
  assert.ok(shell.pid !== undefined);
  const [file, ...extra] = fs.readdirSync(ledger);
  assert.ok(file !== undefined && extra.length === 0);
  const witness = path.join(ledger, file);
  const record = { ...ownIdentity(shell.pid), token };
  assert.deepEqual(JSON.parse(fs.readFileSync(witness, "utf8")), record);
  const stat = fs.statSync(witness);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(verifyProcess({ ...record, published: stat.mtimeMs }), true);
} finally {
  shell.stdin.end("release\n");
  await exited;
}
assert.deepEqual(await exited, [0, null]);

const command = shellCommand("exit 42", dir, token);
async function refused(script = command, detached = true) {
  const child = spawn("bash", ["-c", script], { detached, stdio: "ignore" });
  assert.deepEqual(await once(child, "exit"), [125, null]);
  assert.equal(fs.readdirSync(ledger).length, 1);
}
await refused(command, false);
// A subshell inherits $$, but it is not the caller named by that PID.
await refused(`(${command}); exit $?`);
write(lock, { ...actor, identity: "unverified" });
await refused();
write(lock, actor);
write(path.join(dir, `stopping-${token}.json`), {});
await refused();
