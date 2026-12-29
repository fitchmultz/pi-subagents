import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { CodexAppServerPool } from "../../src/pi-intercom/codex/app-server.ts";
import { trySteerCodexDaemon } from "../../src/pi-intercom/codex/daemon-steer.ts";
import {
  checkCodexHooks,
  hasTrustedSteeringHooks,
  installCodexHooks,
} from "../../src/pi-intercom/codex/install-hooks.ts";
import { json, readJson, record, records } from "../support/assertions.ts";
import { shortCodexHome, startCodexDaemon } from "../support/codex-daemon.ts";
import { deferCleanup } from "../support/cleanup.ts";

nodeTest("Codex daemon absence is a local no-op", async (t) => {
  assert.deepEqual(await trySteerCodexDaemon("thread", "message", shortCodexHome(t)), {
    ok: false,
    reason: "no_control_socket",
  });
});

nodeTest("Codex control WebSocket connects through paths with spaces and non-ASCII", async (t) => {
  const home = mkdtempSync(join(tmpdir(), " é"));
  deferCleanup(t, () => rmSync(home, { recursive: true, force: true }));
  const daemon = await startCodexDaemon(t, home, "active");
  const outcome = await trySteerCodexDaemon("thread", "hello", home);
  assert.equal(outcome.ok, true, outcome.reason);
  await daemon.closed;
  assert.deepEqual(
    daemon.calls.map((call) => call.method),
    ["initialize", "initialized", "thread/read", "thread/turns/list", "turn/steer"],
  );
});

for (const mode of ["active", "idle", "noTurn", "rejected", "stall"] as const) {
  nodeTest(`Codex control WebSocket: ${mode}`, { timeout: 5000 }, async (t) => {
    const home = shortCodexHome(t);
    const daemon = await startCodexDaemon(t, home, mode);
    const message = "test 🐈".repeat(11000);
    const started = performance.now();
    const outcome = await trySteerCodexDaemon("thread", message, home);
    assert.equal(outcome.ok, mode === "active", outcome.reason);
    await daemon.closed;
    if (mode === "stall") {
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 1400 && elapsed < 3000, `Expected a 1500ms timeout, got ${elapsed}ms`);
      assert.deepEqual(
        daemon.calls.map((call) => call.method),
        ["initialize"],
      );
      return;
    }
    const steer = mode === "active" || mode === "rejected";
    assert.deepEqual(
      daemon.calls.map((call) => call.method),
      [
        "initialize",
        "initialized",
        "thread/read",
        ...(mode === "idle" ? [] : ["thread/turns/list"]),
        ...(steer ? ["turn/steer"] : []),
      ],
    );
    assert.deepEqual(daemon.calls[2]?.params, { threadId: "thread" });
    assert.deepEqual(daemon.pongs, ["hello"]);
    if (mode !== "idle") {
      assert.deepEqual(daemon.calls[3]?.params, {
        threadId: "thread",
        sortDirection: "desc",
        limit: 1,
        itemsView: "summary",
      });
    }
    if (steer) {
      assert.deepEqual(daemon.calls[4]?.params, {
        threadId: "thread",
        expectedTurnId: "current",
        input: [{ type: "text", text: message }],
      });
    }
  });
}

const command = "node '/new install/pi-intercom/codex/hook-cli.js'";
const other = { enabled: false, trusted_hash: "leave-alone" };
const unrelated = { matcher: "Bash", hooks: [{ type: "command", command: "other" }] };

// Codex owns configuration storage. The fixture persists RPC edits, reports
// an additional system-only key, and resolves hook trust afresh on every list.
function fakeCodex(t: TestContext) {
  const home = shortCodexHome(t);
  const exe = join(home, "fake-codex.mjs");
  const file = join(home, "hooks.json");
  const config = join(home, "native-config.json");
  const log = join(home, "requests.jsonl");
  writeFileSync(
    exe,
    `#!${process.execPath}
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CODEX_HOME;
const file = join(home, 'hooks.json');
const configFile = join(home, 'native-config.json');
const log = join(home, 'requests.jsonl');
const user = JSON.parse(readFileSync(configFile, 'utf8'));
const flag = name => existsSync(join(home, name));
if (process.argv[2] !== 'app-server') process.exit(1);
function list() {
  const hooks = [];
  const groups = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')).hooks : {};
  for (const [event, entries] of Object.entries(groups)) {
    entries.forEach((group, i) => group.hooks.forEach((hook, j) => {
      const eventName = event[0].toLowerCase() + event.slice(1);
      const key = 'opaque.' + eventName + ':' + i + ':' + j;
      const currentHash = 'sha256:' + eventName + i + j + (hook.command.includes('/old/') ? ':old' : '');
      const state = user.hooks.state[key];
      hooks.push({ key, eventName, source: 'user', handlerType: hook.type, command: hook.command, currentHash,
        matcher: group.matcher ?? null, additionalContextLimit: hook.additionalContextLimit ?? null,
        enabled: state?.enabled === true, trustStatus: state?.trusted_hash === currentHash ? 'trusted' : 'untrusted' });
    }));
  }
  hooks.push({ key: 'plugin', source: 'plugin', handlerType:'command', command:'node /old/pi-intercom/codex/hook-cli.js' });
  const warnings = flag('warn') ? ['invalid matcher'] : [];
  const postState = user.hooks.state['opaque.postToolUse:0:0'];
  const errors = flag('reject-trust') && postState && !String(postState.trusted_hash).endsWith(':old') ? ['post-write verification failed'] : [];
  return {data:[{hooks: user.features.hooks ? hooks : [], warnings, errors}]};
}
function rpc(method, params) {
  if (method === 'initialize') return {};
  if (method === 'hooks/list') return list();
  if (method === 'config/read') {
    const config = structuredClone(user);
    if (!flag('no-layers')) config.hooks.state.system = { enabled: false };
    const layers = params.includeLayers && !flag('no-layers') ? [{name:{type:'user'},config:user}] : undefined;
    return {config,layers};
  }
  if (method !== 'config/batchWrite') throw new Error(method);
  for (const {keyPath,mergeStrategy,value} of params.edits) {
    if (keyPath === 'hooks.state' && mergeStrategy === 'replace' && flag('fail-rollback')) {
      throw new Error('rollback write rejected');
    }
    if (keyPath === 'features.hooks') {
      if (value === null) delete user.features.hooks;
      else user.features.hooks = value;
    }
    else if (keyPath === 'hooks.state' && mergeStrategy === 'upsert') Object.assign(user.hooks.state, value);
    else if (keyPath === 'hooks.state' && mergeStrategy === 'replace') user.hooks.state = value;
    else throw new Error('bad edit');
  }
  writeFileSync(configFile, JSON.stringify(user));
  return {status: 'ok'};
}
for await (const line of createInterface({input: process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) continue;
  appendFileSync(log,JSON.stringify({pid:process.pid,method,params})+'\\n');
  console.log(JSON.stringify({id,result:rpc(method,params)}));
}
`,
    { mode: 0o755 },
  );
  const setConfig = (enabled: boolean, state: Record<string, unknown>) =>
    writeFileSync(config, JSON.stringify({ features: { hooks: enabled }, hooks: { state } }));
  setConfig(false, { other });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map(json);
  const edits = () =>
    calls()
      .filter((call) => call.method === "config/batchWrite")
      .flatMap((call) => records(record(call.params).edits));
  const state = () => record(record(record(readJson(config)).hooks).state);
  const options = { codexHome: home, codexExe: exe, hookCommand: command };
  return { home, file, config, log, options, setConfig, state, calls, edits };
}

nodeTest(
  "Codex installs nine hooks using one native config session, upserts trust and skips unchanged writes",
  async (t) => {
    const { file, options, calls, edits, state } = fakeCodex(t);
    writeFileSync(file, JSON.stringify({ metadata: "keep", hooks: { Stop: [unrelated] } }));
    await installCodexHooks(options);
    assert.equal(new Set(calls().map((call) => call.pid)).size, 1);
    assert.deepEqual(
      calls().map((call) => call.method),
      [
        "initialize",
        "config/read",
        "config/batchWrite",
        "hooks/list",
        "hooks/list",
        "config/batchWrite",
        "config/read",
        "hooks/list",
      ],
    );
    assert.deepEqual(calls()[1]?.params, { includeLayers: true });
    assert.deepEqual(calls().at(-2)?.params, { includeLayers: false });
    assert.deepEqual(calls()[3]?.params, { cwds: [options.codexHome] });
    const document = record(readJson(file));
    assert.equal(document.metadata, "keep");
    const hooks = record(document.hooks);
    const context = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"];
    const events = [
      ...context,
      "PreModelRequest",
      "PostModelRequest",
      "Stop",
      "Interrupt",
      "SessionEnd",
    ];
    assert.equal(Object.keys(hooks).length, 9);
    for (const event of events) {
      const handler = {
        type: "command",
        command,
        ...(context.includes(event) ? { additionalContextLimit: 0 } : {}),
      };
      assert.deepEqual(hooks[event], [
        ...(event === "Stop" ? [unrelated] : []),
        { hooks: [handler] },
      ]);
    }
    const [feature, trust] = edits();
    assert.deepEqual(feature, { keyPath: "features.hooks", mergeStrategy: "replace", value: true });
    assert.equal(trust?.keyPath, "hooks.state");
    assert.equal(trust.mergeStrategy, "upsert");
    assert.equal(Object.keys(record(trust.value)).length, 9);
    assert.deepEqual(state()["opaque.stop:1:0"], { enabled: true, trusted_hash: "sha256:stop10" });
    assert.deepEqual(state().other, other);
    assert.equal(Object.keys(state()).length, 10);
    utimesSync(file, 1700000000, 1700000000);
    await installCodexHooks(options);
    await checkCodexHooks(options);
    assert.equal(edits().length, 2);
    assert.equal(statSync(file).mtimeMs, 1700000000000);
    assert.deepEqual(readJson(file), document);
  },
);

for (const layers of [true, false]) {
  nodeTest(
    `Codex replaces stale trust keys without copying unrelated layers (layers: ${layers})`,
    async (t) => {
      const { home, file, options, setConfig, edits, state } = fakeCodex(t);
      if (!layers) {
        writeFileSync(join(home, "no-layers"), "");
      }
      const old = { type: "command", command: "node /old/pi-intercom/codex/hook-cli.js" };
      writeFileSync(
        file,
        JSON.stringify({
          hooks: { PreToolUse: [{ ...unrelated, hooks: [...unrelated.hooks, old] }] },
        }),
      );
      setConfig(true, { other, "opaque.preToolUse:0:1": { enabled: true, trusted_hash: "stale" } });
      await installCodexHooks(options);
      assert.equal(edits().length, 1);
      assert.equal(edits()[0]?.mergeStrategy, "replace");
      assert.equal(state()["opaque.preToolUse:0:1"], undefined);
      assert.equal(state().system, undefined);
      assert.deepEqual(state().other, other);
      assert.deepEqual(state()["opaque.preToolUse:1:0"], {
        enabled: true,
        trusted_hash: "sha256:preToolUse10",
      });
      assert.deepEqual(record(record(readJson(file)).hooks).PreToolUse, [
        unrelated,
        { hooks: [{ type: "command", command, additionalContextLimit: 0 }] },
      ]);
    },
  );
}

for (const existing of [true, false]) {
  nodeTest(
    `Failed native verification restores ${existing ? "existing trusted hooks and trust state" : "absent hooks.json and prior trust state"}`,
    async (t) => {
      const { home, file, config, options, state } = fakeCodex(t);
      const oldCommand = "node /old/pi-intercom/codex/hook-cli.js";
      let original: string | undefined;
      let priorState: Record<string, unknown> = { other };
      if (existing) {
        await installCodexHooks({ ...options, hookCommand: oldCommand });
        utimesSync(file, 1700000000, 1700000000);
        original = readFileSync(file, "utf8");
        priorState = state();
      }
      writeFileSync(join(home, "reject-trust"), "");
      await assert.rejects(installCodexHooks(options), /post-write verification failed/);
      assert.equal(existsSync(file), existing);
      assert.deepEqual(state(), priorState);
      assert.equal(record(record(readJson(config)).features).hooks, existing);
      if (existing) {
        assert.equal(readFileSync(file, "utf8"), original);
        assert.equal(statSync(file).mtimeMs, 1700000000000);
        await checkCodexHooks({ ...options, hookCommand: oldCommand });
      }
    },
  );
}

nodeTest(
  "Failed native verification clears features.hooks when it was previously absent",
  async (t) => {
    const { home, file, config, options } = fakeCodex(t);
    writeFileSync(config, JSON.stringify({ features: {}, hooks: { state: { other } } }));
    writeFileSync(join(home, "reject-trust"), "");
    await assert.rejects(installCodexHooks(options), /post-write verification failed/);
    const features = record(record(readJson(config)).features);
    assert.equal(Object.hasOwn(features, "hooks"), false);
    assert.equal(existsSync(file), false);
  },
);

nodeTest("Failed hooks.state rollback surfaces both errors via AggregateError", async (t) => {
  const { home, options } = fakeCodex(t);
  await installCodexHooks({ ...options, hookCommand: "node /old/pi-intercom/codex/hook-cli.js" });
  writeFileSync(join(home, "reject-trust"), "");
  writeFileSync(join(home, "fail-rollback"), "");
  await assert.rejects(installCodexHooks(options), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.message, /post-write verification failed/);
    assert.match(error.message, /Failed to restore Codex hooks\.state/);
    return true;
  });
});

nodeTest(
  "Codex verification rejects warnings, disabled features, missing and untrusted hooks, and explicit missing binaries",
  async (t) => {
    const { home, file, options, setConfig, state } = fakeCodex(t);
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
    await assert.rejects(checkCodexHooks(options), /not enabled/);
    await installCodexHooks(options);
    assert.match(check(), /trusted/);
    assert.throws(() => check(join(home, "missing-codex")), /missing-codex.*ENOENT/);
    const trusted = state();
    setConfig(true, { ...trusted, "opaque.stop:0:0": { enabled: true, trusted_hash: "stale" } });
    assert.throws(check, /untrusted/);
    setConfig(true, trusted);
    const document = record(readJson(file));
    writeFileSync(file, JSON.stringify({ hooks: { ...record(document.hooks), Stop: [] } }));
    assert.throws(check, /Stop/);
    writeFileSync(file, JSON.stringify(document));
    writeFileSync(join(home, "warn"), "");
    await assert.rejects(checkCodexHooks(options), /invalid matcher/);
  },
);

nodeTest("Trusted steering requires enabled user command hooks at all three boundaries", () => {
  const hooks = ["preToolUse", "postToolUse", "stop"].map((eventName) => ({
    eventName,
    command,
    source: "user",
    handlerType: "command",
    enabled: true,
    trustStatus: "trusted",
  }));
  assert.equal(hasTrustedSteeringHooks({ data: [{ hooks }] }), true);
  for (const [index, hook] of hooks.entries()) {
    for (const invalid of [
      { enabled: false },
      { source: "plugin" },
      { handlerType: "prompt" },
      { trustStatus: "untrusted" },
      { command: "other" },
    ]) {
      assert.equal(
        hasTrustedSteeringHooks({
          data: [{ hooks: hooks.with(index, { ...hook, ...invalid }) }],
        }),
        false,
        `${hook.eventName}: ${JSON.stringify(invalid)}`,
      );
    }
  }
});

nodeTest(
  "The hub consults native hook trust only when hooks.json exists and dates activation by that file",
  async (t) => {
    const { file, options, home, log, setConfig, config } = fakeCodex(t);
    const previous = process.env.PI_INTERCOM_CODEX_EXE;
    process.env.PI_INTERCOM_CODEX_EXE = options.codexExe;
    const pool = new CodexAppServerPool();
    deferCleanup(t, () => {
      pool.closeAll();
      if (previous === undefined) {
        delete process.env.PI_INTERCOM_CODEX_EXE;
      } else {
        process.env.PI_INTERCOM_CODEX_EXE = previous;
      }
    });
    assert.equal(await pool.trustedCodexHooksMtimeMs(home), undefined);
    assert.equal(existsSync(log), false);
    await installCodexHooks(options);
    const original = readFileSync(file, "utf8");
    utimesSync(file, 1700000000, 1700000000);
    setConfig(true, { other });
    await installCodexHooks(options);
    const activated = statSync(file).mtimeMs;
    assert.ok(activated > 1700000000000);
    assert.equal(readFileSync(file, "utf8"), original);
    const later = new Date(activated + 60000);
    utimesSync(config, later, later);
    assert.equal(await pool.trustedCodexHooksMtimeMs(home), activated);
    writeFileSync(file, '{"hooks":{}}');
    assert.equal(await pool.trustedCodexHooksMtimeMs(home), undefined);
  },
);
