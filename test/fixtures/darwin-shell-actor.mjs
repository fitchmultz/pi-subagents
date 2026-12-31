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
process.env["TZ"] = "UTC0";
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
const published = fs.readdirSync(ledger);
async function refused(/** @type {RegExp} */ diagnostic, script = command, detached = true) {
  const child = spawn("bash", ["-c", script], { detached, stdio: ["ignore", "pipe", "pipe"] });
  let outputBytes = 0;
  child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
    outputBytes += chunk.length;
  });
  let stderr = "";
  child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
    stderr += chunk.toString();
  });
  assert.deepEqual(await once(child, "close"), [125, null]);
  assert.equal(outputBytes, 0, "failed registration must not emit private witness data");
  assert.match(stderr, diagnostic);
  assert.deepEqual(fs.readdirSync(ledger), published);
}
await refused(/process-group birth/, command, false);
// A subshell inherits $$, but it is not the caller named by that PID.
await refused(/actual parent shell/, `(${command}); exit $?`);
// The writer can fail after a partial record even when dd flushes it successfully.
await refused(
  /interrupted writer/,
  `printf() { builtin printf '{'; echo 'interrupted writer' >&2; return 1; }
   export -f printf
   ${command}`,
);
// Make the kernel reject dd's write after exclusive creation, not kill it with SIGXFSZ.
await refused(/File too large/, `trap '' XFSZ; ulimit -f 0; ${command}`);
// Reuse the successful registration's publication path so both link attempts fail.
await refused(/File exists/, ready);
write(lock, { ...actor, identity: "unverified" });
await refused(/owner was replaced/);
write(lock, actor);
write(path.join(dir, `stopping-${token}.json`), {});
await refused(/owner is stopping/);
