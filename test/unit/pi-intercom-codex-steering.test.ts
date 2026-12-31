import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { CodexAppServerPool, withCodexAppServer } from "../../src/pi-intercom/codex/app-server.ts";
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

for (const mode of ["active", "idle", "noTurn", "rejected", "stall"] as const) {
  nodeTest(`Codex control WebSocket: ${mode}`, { timeout: 5000 }, async (t) => {
    // The successful round trip also exercises a socket path with spaces and non-ASCII.
    const home =
      mode === "active"
        ? mkdtempSync(join(process.platform === "android" ? tmpdir() : "/tmp", "icx é"))
        : shortCodexHome(t);
    if (mode === "active") {
      deferCleanup(t, () => rmSync(home, { recursive: true, force: true }));
    }
    const daemon = await startCodexDaemon(t, home, mode);
    const message = mode === "active" ? "test 🐈".repeat(11000) : "hello";
    const outcome = await trySteerCodexDaemon("thread", message, home);
    assert.equal(outcome.ok, mode === "active", outcome.reason);
    await daemon.closed;
    if (mode === "stall") {
      assert.match(outcome.reason ?? "", /closed|aborted/u);
      assert.deepEqual(
        daemon.calls.map((call) => call["method"]),
        ["initialize"],
      );
      return;
    }
    if (mode === "idle" || mode === "noTurn") {
      assert.equal(outcome.reason, "no_active_turn");
    } else if (mode === "rejected") {
      assert.equal(outcome.reason, "Codex control RPC failed");
    }
    const steer = mode === "active" || mode === "rejected";
    assert.deepEqual(
      daemon.calls.map((call) => call["method"]),
      [
        "initialize",
        "initialized",
        "thread/read",
        ...(mode === "idle" ? [] : ["thread/turns/list"]),
        ...(steer ? ["turn/steer"] : []),
      ],
    );
    assert.deepEqual(daemon.calls[2]?.["params"], { threadId: "thread" });
    assert.deepEqual(daemon.pongs, ["hello"]);
    if (mode !== "idle") {
      assert.deepEqual(daemon.calls[3]?.["params"], {
        threadId: "thread",
        sortDirection: "desc",
        limit: 1,
        itemsView: "summary",
      });
    }
    if (steer) {
      assert.deepEqual(daemon.calls[4]?.["params"], {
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
      const state = user.hooks?.state?.[key];
      hooks.push({ key, eventName, source: 'user', handlerType: hook.type, command: hook.command, currentHash,
        matcher: group.matcher ?? null, additionalContextLimit: hook.additionalContextLimit ?? null,
        enabled: state?.enabled === true, trustStatus: state?.trusted_hash === currentHash ? 'trusted' : 'untrusted' });
    }));
  }
  hooks.push({ key: 'plugin', source: 'plugin', handlerType:'command', command:'node /old/pi-intercom/codex/hook-cli.js' });
  const warnings = flag('warn') ? ['invalid matcher'] : [];
  const postState = user.hooks?.state?.['opaque.postToolUse:0:0'];
  const errors = flag('reject-trust') && postState && !String(postState.trusted_hash).endsWith(':old') ? ['post-write verification failed'] : [];
  return {data:[{hooks: user.features.hooks ? hooks : [], warnings, errors}]};
}
function rpc(method, params) {
  if (method === 'initialize') return {};
  if (method === 'hooks/list') return list();
  if (method === 'config/read') {
    const config = structuredClone(user);
    if (!flag('no-layers')) config.hooks = { state: { ...user.hooks?.state, system: { enabled: false } } };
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
    else if (keyPath === 'hooks.state' && mergeStrategy === 'upsert') {
      user.hooks = { state: { ...user.hooks?.state, ...value } };
    }
    else if (keyPath === 'hooks.state' && mergeStrategy === 'replace') user.hooks = { state: value };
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
      .filter((call) => call["method"] === "config/batchWrite")
      .flatMap((call) => records(record(call["params"])["edits"]));
  const state = () => record(record(record(readJson(config))["hooks"])["state"]);
  const options = { codexHome: home, codexExe: exe, hookCommand: command };
  return { home, file, config, log, options, setConfig, state, calls, edits };
}

nodeTest(
  "Codex installs nine hooks using one native config session, upserts trust and skips unchanged writes",
  async (t) => {
    const { file, options, calls, edits, state } = fakeCodex(t);
    writeFileSync(file, JSON.stringify({ metadata: "keep", hooks: { Stop: [unrelated] } }));
    await installCodexHooks(options);
    assert.equal(new Set(calls().map((call) => call["pid"])).size, 1);
    const document = record(readJson(file));
    assert.equal(document["metadata"], "keep");
    const hooks = record(document["hooks"]);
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
    assert.equal(trust?.["keyPath"], "hooks.state");
    assert.equal(trust["mergeStrategy"], "upsert");
    assert.equal(Object.keys(record(trust["value"])).length, 9);
    assert.deepEqual(state()["opaque.stop:1:0"], { enabled: true, trusted_hash: "sha256:stop10" });
    assert.deepEqual(state()["other"], other);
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
      assert.equal(edits()[0]?.["mergeStrategy"], "replace");
      assert.equal(state()["opaque.preToolUse:0:1"], undefined);
      assert.equal(state()["system"], undefined);
      assert.deepEqual(state()["other"], other);
      assert.deepEqual(state()["opaque.preToolUse:1:0"], {
        enabled: true,
        trusted_hash: "sha256:preToolUse10",
      });
      assert.deepEqual(record(record(readJson(file))["hooks"])["PreToolUse"], [
        unrelated,
        { hooks: [{ type: "command", command, additionalContextLimit: 0 }] },
      ]);
    },
  );
}

for (const feature of ["enabled", "disabled", "absent"] as const) {
  nodeTest(
    `Failed trust verification restores hooks.json and a previously ${feature} hooks feature`,
    async (t) => {
      const { home, file, config, options } = fakeCodex(t);
      const existing = feature === "enabled";
      const oldCommand = "node /old/pi-intercom/codex/hook-cli.js";
      if (existing) {
        await installCodexHooks({ ...options, hookCommand: oldCommand });
        utimesSync(file, 1700000000, 1700000000);
      } else if (feature === "absent") {
        writeFileSync(config, JSON.stringify({ features: {}, hooks: { state: { other } } }));
      }
      const priorConfig = readJson(config);
      const priorHooks = existing ? readFileSync(file, "utf8") : undefined;
      writeFileSync(join(home, "reject-trust"), "");
      await assert.rejects(installCodexHooks(options), /post-write verification failed/u);
      assert.deepEqual(readJson(config), priorConfig);
      assert.equal(existsSync(file), existing);
      if (existing) {
        assert.equal(readFileSync(file, "utf8"), priorHooks);
        assert.equal(statSync(file).mtimeMs, 1700000000000);
        await checkCodexHooks({ ...options, hookCommand: oldCommand });
      }
    },
  );
}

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
    writeFileSync(file, JSON.stringify({ hooks: { ...record(document["hooks"]), Stop: [] } }));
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
  const trusted = (rows: typeof hooks) => hasTrustedSteeringHooks({ data: [{ hooks: rows }] });
  assert.equal(trusted(hooks), true);
  for (const hook of hooks) {
    assert.equal(trusted(hooks.filter((row) => row !== hook)), false, hook.eventName);
  }
  const stop = hooks.at(-1);
  assert.ok(stop);
  for (const invalid of [
    { enabled: false },
    { source: "plugin" },
    { handlerType: "prompt" },
    { trustStatus: "untrusted" },
    { command: "other" },
  ]) {
    assert.equal(
      trusted(hooks.with(hooks.length - 1, { ...stop, ...invalid })),
      false,
      JSON.stringify(invalid),
    );
  }
});

nodeTest(
  "The hub consults native hook trust only when hooks.json exists and dates activation by that file",
  async (t) => {
    const { file, options, home, log, setConfig, config } = fakeCodex(t);
    const previous = process.env["PI_INTERCOM_CODEX_EXE"];
    process.env["PI_INTERCOM_CODEX_EXE"] = options.codexExe;
    const pool = new CodexAppServerPool();
    deferCleanup(t, () => {
      pool.closeAll();
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_CODEX_EXE"];
      } else {
        process.env["PI_INTERCOM_CODEX_EXE"] = previous;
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

nodeTest(
  "an empty user hook state does not inherit foreign trust keys during replacement",
  async (t) => {
    const { config, file, options, edits, state } = fakeCodex(t);
    writeFileSync(config, JSON.stringify({ features: { hooks: true } }));
    const old = {
      hooks: [{ type: "command", command: "node /old/pi-intercom/codex/hook-cli.js" }],
    };
    // Two managed entries collapse to one, forcing replacement of stale trust keys.
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [old, old] } }));
    await installCodexHooks(options);
    assert.equal(edits()[0]?.["mergeStrategy"], "replace");
    assert.equal(Object.hasOwn(state(), "system"), false);
    assert.equal(Object.hasOwn(state(), "opaque.stop:1:0"), false);
    assert.deepEqual(state()["opaque.stop:0:0"], { enabled: true, trusted_hash: "sha256:stop00" });
  },
);

nodeTest(
  "Codex app-server ignores server-initiated request frames and rejects responses missing result",
  async (t) => {
    const home = shortCodexHome(t);
    const exe = join(home, "fake-codex-rpc.mjs");
    writeFileSync(
      exe,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'initialize') {
    console.log(JSON.stringify({ id, result: {} }));
  } else if (method === 'server/request-collision') {
    // Emit a server-initiated request with the same numeric id BEFORE the real response.
    console.log(JSON.stringify({ id, method: 'server/ping', params: {} }));
    console.log(JSON.stringify({ id, result: { ok: true } }));
  } else if (method === 'missing/result') {
    console.log(JSON.stringify({ id }));
  }
}
`,
      { mode: 0o755 },
    );
    await withCodexAppServer(home, exe, async (request) => {
      const ok = await request("server/request-collision", {});
      assert.deepEqual(ok, { ok: true });
      await assert.rejects(request("missing/result", {}), /missing result/);
    });
  },
);

nodeTest("Codex control steer reports a socket close during initialization", async (t) => {
  const home = shortCodexHome(t);
  const directory = join(home, "app-server-control");
  mkdirSync(directory, { recursive: true });
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.close();
  });
  const sockPath = join(directory, "app-server-control.sock");
  await new Promise<void>((resolve) => {
    server.listen(sockPath, resolve);
  });
  deferCleanup(t, async () => {
    wss.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  assert.deepEqual(await trySteerCodexDaemon("thread", "hello", home), {
    ok: false,
    reason: "Codex control socket closed",
  });
});

nodeTest("Codex hooks install and rollback preserve symlinked hooks.json targets", async (t) => {
  const { home, file, options } = fakeCodex(t);
  const dotfilesDir = shortCodexHome(t);
  const realTarget = join(dotfilesDir, "hooks.json");
  const oldCommand = "node /old/pi-intercom/codex/hook-cli.js";
  const initialContent = `${JSON.stringify({ hooks: { PreToolUse: [unrelated] } }, null, 2)}\n`;
  writeFileSync(realTarget, initialContent, { mode: 0o600 });
  symlinkSync(realTarget, file);

  await installCodexHooks({ ...options, hookCommand: oldCommand });
  assert.equal(lstatSync(file).isSymbolicLink(), true, "install must preserve hooks.json symlink");
  assert.match(readFileSync(realTarget, "utf8"), /\/old\/pi-intercom\/codex\/hook-cli\.js/);
  utimesSync(realTarget, 1700000000, 1700000000);
  const priorContent = readFileSync(realTarget, "utf8");

  // Rollback on post-write verification failure must write, fail verify, restore target bytes & mtime, and preserve symlink.
  writeFileSync(join(home, "reject-trust"), "");
  await assert.rejects(installCodexHooks(options), /post-write verification failed/);
  assert.equal(lstatSync(file).isSymbolicLink(), true, "rollback must preserve hooks.json symlink");
  assert.equal(readFileSync(realTarget, "utf8"), priorContent);
  assert.equal(statSync(realTarget).mtimeMs, 1700000000000);
});

nodeTest("Codex hooks install and rollback follow multi-hop dangling symlinks", async (t) => {
  const { home, file, options } = fakeCodex(t);
  const dotfilesDir = shortCodexHome(t);
  const aliasLink = join(dotfilesDir, "hooks-alias.json");
  const absentTarget = join(dotfilesDir, "hooks-target.json");
  symlinkSync(absentTarget, aliasLink);
  symlinkSync(aliasLink, file);

  // Exercise rollback from an initially absent dangling target (initial hooks/list succeeds, write creates target, verify fails, rollback deletes target).
  writeFileSync(join(home, "reject-trust"), "");
  await assert.rejects(installCodexHooks(options), /post-write verification failed/);
  assert.equal(lstatSync(file).isSymbolicLink(), true, "hooks.json symlink preserved on rollback");
  assert.equal(lstatSync(aliasLink).isSymbolicLink(), true, "alias symlink preserved on rollback");
  assert.equal(existsSync(absentTarget), false, "dangling target removed on rollback");

  // Clean install creates final target while preserving both symlinks.
  rmSync(join(home, "reject-trust"), { force: true });
  await installCodexHooks(options);
  assert.equal(lstatSync(file).isSymbolicLink(), true, "hooks.json symlink preserved");
  assert.equal(lstatSync(aliasLink).isSymbolicLink(), true, "intermediate alias symlink preserved");
  assert.equal(existsSync(absentTarget), true, "final target created");
  assert.match(readFileSync(absentTarget, "utf8"), /hook-cli\.js/);
});

nodeTest(
  "Codex hooks follow POSIX path resolution for '..' after symlinked directories on dangling targets",
  async (t) => {
    const { home, file, options } = fakeCodex(t);
    const configDir = join(home, "releases", "r1", "config");
    mkdirSync(configDir, { recursive: true });
    symlinkSync("releases/r1/config", join(home, "current"));
    symlinkSync("current/../hooks-target.json", file);

    await installCodexHooks(options);

    const posixTarget = join(home, "releases", "r1", "hooks-target.json");
    const lexicalWrongTarget = join(home, "hooks-target.json");
    assert.equal(lstatSync(file).isSymbolicLink(), true, "hooks.json symlink preserved");
    assert.equal(existsSync(posixTarget), true, "target created in releases/r1/hooks-target.json");
    assert.equal(
      existsSync(lexicalWrongTarget),
      false,
      "must not collapse '..' before symlink dir",
    );
    assert.match(readFileSync(posixTarget, "utf8"), /hook-cli\.js/);
    assert.equal(readFileSync(file, "utf8"), readFileSync(posixTarget, "utf8"));
  },
);

nodeTest(
  "Codex hooks preserve literal backslashes in POSIX dangling symlink filenames",
  { skip: process.platform === "win32" },
  async (t) => {
    const { home, file, options } = fakeCodex(t);
    const targetName = String.raw`hooks\local.json`;
    symlinkSync(targetName, file);

    await installCodexHooks(options);

    const literalTarget = join(home, targetName);
    assert.equal(lstatSync(file).isSymbolicLink(), true, "hooks.json symlink preserved");
    assert.equal(existsSync(literalTarget), true, "target filename with backslash created");
    assert.equal(existsSync(join(home, "hooks", "local.json")), false, "must not split on '\\'");
    assert.match(readFileSync(literalTarget, "utf8"), /hook-cli\.js/);
  },
);
