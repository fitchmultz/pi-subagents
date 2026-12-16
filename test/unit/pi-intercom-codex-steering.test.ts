import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { trySteerCodexDaemon } from "../../src/pi-intercom/codex/daemon-steer.ts";
import {
  checkCodexHooks,
  installCodexHooks,
  readTrustedCodexHooksMtimeMs,
} from "../../src/pi-intercom/codex/install-hooks.ts";
import { readJson, record, records } from "../support/assertions.ts";
import { shortCodexHome, startCodexDaemon } from "../support/codex-daemon.ts";

nodeTest("Codex daemon absence is a local no-op", async (t) => {
  assert.deepEqual(await trySteerCodexDaemon("thread", "message", shortCodexHome(t)), {
    ok: false,
    reason: "no_control_socket",
  });
});

for (const mode of ["active", "idle", "noTurn", "rejected", "stall"] as const) {
  nodeTest(`Codex control WebSocket: ${mode}`, { timeout: 5000 }, async (t) => {
    const home = shortCodexHome(t);
    const daemon = await startCodexDaemon(t, home, mode);
    const message = "test 🐈".repeat(11000);
    const outcome = await trySteerCodexDaemon("thread", message, home);
    assert.equal(outcome.ok, mode === "active", outcome.reason);
    await daemon.closed;
    if (mode === "stall") {
      assert.deepEqual(
        daemon.calls.map((call) => call.method),
        ["initialize"],
      );
      return;
    }
    const steer = mode === "active" || mode === "rejected";
    assert.deepEqual(
      daemon.calls.map((call) => call.method),
      ["initialize", "initialized", "thread/read", ...(steer ? ["turn/steer"] : [])],
    );
    assert.deepEqual(daemon.calls[2]?.params, { threadId: "thread", includeTurns: true });
    assert.deepEqual(daemon.pongs, ["hello"]);
    if (steer) {
      assert.deepEqual(daemon.calls[3]?.params, {
        threadId: "thread",
        expectedTurnId: "current",
        input: [{ type: "text", text: message }],
      });
    }
  });
}

function fakeCodex(home: string): string {
  const exe = join(home, "fake-codex.mjs");
  writeFileSync(
    exe,
    `#!${process.execPath}
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CODEX_HOME;
const file = join(home, 'hooks.json');
const config = readFileSync(join(home, 'config.toml'), 'utf8');
const hooks = [];
if (process.argv[2] !== 'app-server') process.exit(1);
for (const [event, groups] of Object.entries(JSON.parse(readFileSync(file,'utf8')).hooks)) {
  groups.forEach((group, i) => group.hooks.forEach((hook, j) => {
    const eventName = event[0].toLowerCase() + event.slice(1);
    const key = realpathSync(file) + ':' + eventName.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase()) + ':' + i + ':' + j;
    const currentHash = 'sha256:' + eventName + i + j;
    const section = config.split('[hooks.state.' + JSON.stringify(key) + ']')[1]?.split('[')[0] ?? '';
    const trusted = section.includes('trusted_hash = ' + JSON.stringify(currentHash));
    hooks.push({ key, eventName, source: 'user', handlerType: hook.type, command: hook.command, currentHash,
      enabled: !section.includes('enabled = false'), trustStatus: trusted ? 'trusted' : 'untrusted' });
  }));
}
hooks.push({ ...hooks[0], key: 'not-user', source: 'plugin', command: 'node /old/pi-intercom/codex/hook-cli.js' });
for await (const line of createInterface({input: process.stdin})) {
  const {id, method} = JSON.parse(line);
  if (id === undefined) continue;
  const warnings = existsSync(join(home,'warn')) ? ['invalid matcher'] : [];
  const result = method === 'hooks/list' ? {data:[{hooks, warnings, errors:[]}]} : {};
  console.log(JSON.stringify({id,result}));
}
`,
    { mode: 0o755 },
  );
  return exe;
}

nodeTest(
  "Codex install preserves user hooks and TOML, retires moved keys and verifies authoritative hashes",
  async (t) => {
    const home = shortCodexHome(t);
    const file = join(home, "hooks.json");
    const config = join(home, "config.toml");
    const command = "node '/new install/pi-intercom/codex/hook-cli.js'";
    const own = { type: "command", command: "node /old/pi-intercom/codex/hook-cli.js" };
    const user = { type: "command", command: "node /my/hooks.js" };
    const unrelated = { matcher: "Bash", hooks: [user] };
    writeFileSync(
      file,
      JSON.stringify({
        metadata: "keep",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [user, own] }],
          PostToolUse: [unrelated, { matcher: "Read", hooks: [own] }],
          Stop: [unrelated],
        },
      }),
    );
    const key = realpathSync(file);
    const unrelatedState = `[hooks.state."${key}:pre_tool_use:0:0"]\nenabled = false\ntrusted_hash = "mine"\n`;
    const other = `# shared config\ndeveloper_instructions = """\n[features]\nhooks = false\n"""\n[projects."/work"]\ntrust_level = "trusted"\n${unrelatedState}`;
    writeFileSync(
      config,
      `${other}[features] # overrides\n  hooks  = false  # keep this\nother = true\n[hooks.state."${key}:pre_tool_use:0:1"]\nenabled = true\ntrusted_hash = "stale"\n[hooks.state."${key}:post_tool_use:1:0"]\nenabled = false\ntrusted_hash = "old" # update here\n`,
    );
    const options = { codexHome: home, codexExe: fakeCodex(home), hookCommand: command };
    assert.equal(readTrustedCodexHooksMtimeMs(home), undefined);
    await installCodexHooks(options);
    const document = record(readJson(file));
    assert.equal(document.metadata, "keep");
    const hooks = record(document.hooks);
    const context = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"];
    const all = [
      ...context,
      "PreModelRequest",
      "PostModelRequest",
      "Stop",
      "Interrupt",
      "SessionEnd",
    ];
    assert.equal(Object.keys(hooks).length, 9);
    for (const event of all) {
      const expected = {
        type: "command",
        command,
        ...(context.includes(event) ? { additionalContextLimit: 0 } : {}),
      };
      const preserved = ["PreToolUse", "PostToolUse", "Stop"].includes(event) ? [unrelated] : [];
      assert.deepEqual(records(hooks[event]), [...preserved, { hooks: [expected] }]);
    }
    const installed = readFileSync(config, "utf8");
    assert.ok(
      installed.startsWith(
        `${other}[features] # overrides\n  hooks  = true  # keep this\nother = true\n`,
      ),
    );
    assert.ok(
      installed.includes(
        `[hooks.state."${key}:post_tool_use:1:0"]\nenabled = true\ntrusted_hash = "sha256:postToolUse10" # update here`,
      ),
    );
    assert.doesNotMatch(installed, /stale|not-user|pre_tool_use:0:1/);
    const mtime = statSync(file).mtimeMs;
    assert.equal(readTrustedCodexHooksMtimeMs(home), mtime);
    await installCodexHooks(options);
    await checkCodexHooks(options);
    assert.equal(readFileSync(config, "utf8"), installed);
    assert.deepEqual(readJson(file), document);
    assert.equal(readTrustedCodexHooksMtimeMs(home), mtime);
    const check = (exe = options.codexExe) =>
      execFileSync(
        process.execPath,
        [
          "src/pi-intercom/codex/install-hooks.ts",
          "--check",
          "--codex-home",
          home,
          "--codex-exe",
          exe,
          "--hook-command",
          command,
        ],
        { stdio: "pipe", encoding: "utf8" },
      );
    assert.match(check(), /trusted/);
    assert.throws(() => check(join(home, "missing-codex")), /missing-codex.*ENOENT/);
    writeFileSync(config, installed.replace("sha256:postToolUse10", ""));
    assert.equal(readTrustedCodexHooksMtimeMs(home), undefined);
    assert.throws(check, /untrusted/);
    writeFileSync(config, installed);
    writeFileSync(file, JSON.stringify({ hooks: { ...hooks, Stop: [unrelated] } }));
    assert.equal(readTrustedCodexHooksMtimeMs(home), undefined);
    assert.throws(check, /Stop/);
    writeFileSync(file, JSON.stringify(document));
    writeFileSync(join(home, "warn"), "");
    await assert.rejects(checkCodexHooks(options), /invalid matcher/);
  },
);

nodeTest(
  "Codex hook activation time follows trust changes, not unrelated configuration edits",
  async (t) => {
    const home = shortCodexHome(t);
    const file = join(home, "hooks.json");
    const config = join(home, "config.toml");
    const options = { codexHome: home, codexExe: fakeCodex(home) };
    writeFileSync(file, '{"hooks":{}}');
    writeFileSync(config, "[features]\nhooks = true\n");
    await installCodexHooks(options);
    const previous = readFileSync(file, "utf8");
    utimesSync(file, 1700000000, 1700000000);
    writeFileSync(config, "[features]\nhooks = true\n");
    assert.equal(readTrustedCodexHooksMtimeMs(home), undefined);
    await installCodexHooks(options);
    assert.equal(readFileSync(file, "utf8"), previous);
    const trusted = statSync(file).mtimeMs;
    assert.ok(trusted > 1700000000000);
    assert.equal(readTrustedCodexHooksMtimeMs(home), trusted);
    writeFileSync(config, '\n[projects."/new"]\ntrust_level = "trusted"\n', { flag: "a" });
    const later = new Date(trusted + 60000);
    utimesSync(config, later, later);
    assert.ok(statSync(config).mtimeMs > trusted);
    assert.equal(readTrustedCodexHooksMtimeMs(home), trusted);
  },
);

nodeTest(
  "Codex feature insertion preserves trailing comments and unrelated TOML-only escapes",
  async (t) => {
    const home = shortCodexHome(t);
    const config = join(home, "config.toml");
    const before = "[features]\nother = true\n";
    const after =
      '\n# Memory behavior\n[memories]\nuse_memories = true\n[hooks.state."other\\U00000021"]\nenabled = false\n';
    writeFileSync(join(home, "hooks.json"), '{"hooks":{}}');
    writeFileSync(config, before + after);
    await installCodexHooks({ codexHome: home, codexExe: fakeCodex(home) });
    assert.ok(readFileSync(config, "utf8").startsWith(`${before}hooks = true\n${after}`));
    assert.equal(readTrustedCodexHooksMtimeMs(home), statSync(join(home, "hooks.json")).mtimeMs);
  },
);
