import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readJson, record } from "../support/assertions.ts";
import { harnessTempDir, spawnHarnessProcess } from "../support/intercom-harness-fixtures.ts";
import { CodexAppServerPool, withCodexAppServer } from "../../src/pi-intercom/codex/app-server.ts";
import { installCodexHooks } from "../../src/pi-intercom/codex/install-hooks.ts";
import { sendViaCodexQueue } from "../../src/pi-intercom/codex/wake.ts";
import { isPidDead } from "../../src/pi-intercom/harness/paths.ts";

function executable(t: TestContext, code: string): string {
  const exe = path.join(harnessTempDir(t), "fake-codex");
  fs.writeFileSync(exe, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  return exe;
}

function useCodexExecutable(t: TestContext, exe: string): void {
  t.mock.property(process, "env", { ...process.env, PI_INTERCOM_CODEX_EXE: exe });
}

const rpcFixture = `
const fs = require("node:fs");
const path = require("node:path");
const rl = require("node:readline").createInterface({ input: process.stdin });
const home = process.env.CODEX_HOME;
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
`;

const history = (home: string) => ({
  codexHome: home,
  threadId: "app-thread",
  session: { id: "codex-app-thread", model: "fixture", cwd: home },
  query: {},
});

nodeTest(
  "app-server fails on stdout EOF and replaces a TERM-resistant child only after exit",
  { timeout: 9000 },
  async (t) => {
    const home = harnessTempDir(t);
    const exe = executable(
      t,
      rpcFixture +
        `
    const marker = path.join(home, "old-pid");
    const first = !fs.existsSync(marker);
    if (first) {
      fs.writeFileSync(marker, String(process.pid));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    }
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        if (!first) {
          try {
            process.kill(Number(fs.readFileSync(marker)), 0);
            process.exit(91);
          } catch (error) {
            if (error.code !== "ESRCH") process.exit(92);
          }
        }
        reply(msg.id, {});
      }
      if (msg.method === "thread/turns/list") {
        if (first) {
          process.stderr.write("left-outside-tail " + "x".repeat(80_000) + " diagnostic tail", () => {
            process.stdout.end();
          });
        } else {
          reply(msg.id, { data: [{ id: "result", status: "completed", items: [{ type: "agentMessage", text: "replacement answer" }] }] });
        }
      }
    });
  `,
    );
    useCodexExecutable(t, exe);
    await using pool = new CodexAppServerPool();
    const start = Date.now();
    const failed = await pool.readLastMessage(history(home));
    assert.ok("error" in failed);
    assert.match(failed.error, /stdout closed.*diagnostic tail/);
    assert.doesNotMatch(failed.error, /left-outside-tail/);
    assert.ok(Date.now() - start < 3000);
    const replacement = await pool.readLastMessage(history(home));
    assert.equal(record(replacement)["text"], "replacement answer");
    assert.equal(isPidDead(Number(fs.readFileSync(path.join(home, "old-pid")))), true);
  },
);

nodeTest(
  "natural app-server exits identify the exit code and stderr",
  { timeout: 5000 },
  async (t) => {
    const exe = executable(
      t,
      rpcFixture +
        `
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") reply(msg.id, {});
      if (msg.method === "fatal") process.stderr.write("specific exit report", () => process.exit(19));
    });
  `,
    );
    await assert.rejects(
      withCodexAppServer(harnessTempDir(t), exe, (request) => request("fatal", {})),
      /exit code 19.*specific exit report/,
    );
  },
);

nodeTest(
  "thread metadata RPC is bounded and standalone install clients can remain idle",
  { timeout: 9500 },
  async (t) => {
    const home = harnessTempDir(t);
    const exe = executable(
      t,
      rpcFixture +
        `
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize" || msg.method === "probe") reply(msg.id, { ok: true });
    });
  `,
    );
    useCodexExecutable(t, exe);
    await using pool = new CodexAppServerPool();
    const title = pool.readThreadInfo("missing-title", home);
    const install = withCodexAppServer(home, exe, async (request) => {
      await delay(5300);
      return await request("probe", {});
    });
    const started = Date.now();
    assert.deepEqual(await title, {});
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(await install, { ok: true });
  },
);

nodeTest(
  "Codex wake times out even when the command traps SIGTERM",
  { timeout: 13_000 },
  async (t) => {
    const home = harnessTempDir(t);
    const exe = executable(
      t,
      `
    require("node:fs").writeFileSync(require("node:path").join(process.env.CODEX_HOME, "pid"), String(process.pid));
    process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 1500); });
    setInterval(() => {}, 1000);
  `,
    );
    t.after(() => {
      const file = path.join(home, "pid");
      if (fs.existsSync(file)) {
        const pid = Number(fs.readFileSync(file));
        if (!isPidDead(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    });
    const result = await sendViaCodexQueue("thread", "wake", { codexHome: home, codexExe: exe });
    assert.equal(result.ok, false);
    assert.equal(isPidDead(Number(fs.readFileSync(path.join(home, "pid")))), true);
  },
);

const hookInstallerFixture =
  rpcFixture +
  `
const configPath = path.join(home, "test-config.json");
const hookPath = path.join(home, "hooks.json");
const read = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
rl.on("line", (line) => {
  const {id, method, params} = JSON.parse(line);
  const cfg = read(configPath, {});
  if (method === "initialize") {
    const prior = read(path.join(home, "last-process.json"), 0);
    if (prior !== 0) {
      try {
        process.kill(prior, 0);
        process.exit(91);
      } catch (error) {
        if (error.code !== "ESRCH") process.exit(92);
      }
    }
    fs.writeFileSync(path.join(home, "last-process.json"), String(process.pid));
    reply(id, {});
  }
  if (method === "config/read") reply(id, { config: cfg });
  if (method === "config/batchWrite") {
    const fail = read(path.join(home, "fail-method.json"), "");
    let exit = false;
    for (const {keyPath, value} of params.edits) {
      if (keyPath === "features.hooks") {
        if (value === null) delete cfg.features.hooks;
        else cfg.features.hooks = value;
        exit ||= fail === keyPath && value === true;
      } else if (keyPath === "hooks.state") {
        cfg.hooks.state = value;
        exit ||= fail === keyPath && Object.hasOwn(value, "Stop");
      }
    }
    fs.writeFileSync(configPath, JSON.stringify(cfg));
    if (exit) {
      fs.writeFileSync(path.join(home, "failed-edit"), fail);
      process.exit(73);
    }
    reply(id, {});
  }
  if (method === "hooks/list") {
    const doc = read(hookPath, {});
    const hooks = Object.entries(doc.hooks ?? {}).flatMap(([eventName, groups]) =>
      groups.flatMap(group => group.hooks.map(hook => ({
        eventName, source: "user", handlerType: "command", command: hook.command,
        key: eventName, currentHash: "hash:" + eventName,
        enabled: cfg.hooks.state[eventName]?.enabled === true,
        trustStatus: cfg.hooks.state[eventName]?.trusted_hash === "hash:" + eventName ? "trusted" : "untrusted",
        additionalContextLimit: hook.additionalContextLimit ?? null
      })))
    );
    reply(id, { data: [{ hooks }] });
  }
});
`;

nodeTest(
  "Codex install rolls back a persisted feature or trust edit after loss of the RPC response",
  { timeout: 9000 },
  async (t) => {
    const exe = executable(t, hookInstallerFixture);
    for (const failedEdit of ["features.hooks", "hooks.state"]) {
      const home = harnessTempDir(t);
      const configFile = path.join(home, "test-config.json");
      const original = {
        features: {},
        hooks: { state: { unrelated: { enabled: true, trusted_hash: "keep" } } },
      };
      fs.writeFileSync(configFile, JSON.stringify(original));
      fs.writeFileSync(path.join(home, "fail-method.json"), JSON.stringify(failedEdit));
      fs.writeFileSync(path.join(home, "hooks.json"), '{"hooks":{}}\n');
      await assert.rejects(
        installCodexHooks({ codexHome: home, codexExe: exe, hookCommand: "test hook" }),
        /app-server/,
      );
      assert.equal(fs.readFileSync(path.join(home, "failed-edit"), "utf8"), failedEdit);
      assert.deepEqual(readJson(configFile), original, failedEdit);
      assert.equal(fs.readFileSync(path.join(home, "hooks.json"), "utf8"), '{"hooks":{}}\n');
    }
  },
);

for (const lockType of ["empty file", "FIFO"] as const) {
  nodeTest(
    `Codex install times out without removing a lock backed by a ${lockType}`,
    { skip: lockType === "FIFO" && process.platform === "win32", timeout: 8000 },
    async (t) => {
      const home = harnessTempDir(t);
      const lock = path.join(home, ".pi-intercom-hooks.lock");
      if (lockType === "FIFO") {
        execFileSync("mkfifo", [lock]);
      } else {
        fs.writeFileSync(lock, "");
      }
      const installer = new URL("../../src/pi-intercom/codex/install-hooks.ts", import.meta.url);
      const { closed } = spawnHarnessProcess(t, [
        "--input-type=module",
        "--eval",
        `
import assert from "node:assert/strict";
import { mock } from "node:test";
import { installCodexHooks } from ${JSON.stringify(installer.href)};
let now = 0;
mock.method(performance, "now", () => now);
const home = ${JSON.stringify(home)};
const attempt = installCodexHooks({ codexHome: home, codexExe: home + "/unused" });
now = 20_000;
await assert.rejects(attempt, (error) =>
  error.message.includes("Timed out") && error.message.includes(${JSON.stringify(lock)})
);
`,
      ]);
      assert.deepEqual(await closed, [0, null]);
      if (lockType === "FIFO") {
        assert.ok(fs.lstatSync(lock).isFIFO());
      } else {
        assert.equal(fs.readFileSync(lock, "utf8"), "");
      }
      assert.equal(fs.existsSync(path.join(home, "hooks.json")), false);
    },
  );
}

for (const failure of ["rename", "directory fsync"] as const) {
  nodeTest(
    failure === "rename"
      ? "Codex install leaves hooks.json untouched when rename fails"
      : "Codex install restores hooks.json when directory fsync fails after replacement",
    { skip: failure === "directory fsync" && fs.constants.O_DIRECTORY === 0, timeout: 9000 },
    async (t) => {
      const home = harnessTempDir(t);
      const exe = executable(t, hookInstallerFixture);
      const hookPath = path.join(home, "hooks.json");
      const original = '{"hooks":{}}\n';
      const fault = Object.assign(new Error(`${failure} failed`), { code: "EIO" });
      fs.writeFileSync(hookPath, original);
      fs.writeFileSync(
        path.join(home, "test-config.json"),
        '{"features":{"hooks":true},"hooks":{"state":{}}}',
      );
      const rename = fs.renameSync;
      const sync = fs.fsyncSync;
      let published = false;
      let injected = false;
      t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
        if (args[1] !== hookPath) {
          rename(...args);
          return;
        }
        if (failure === "rename") {
          throw fault;
        }
        rename(...args);
        published = true;
      });
      if (failure === "directory fsync") {
        t.mock.method(fs, "fsyncSync", (fd: number) => {
          if (published && !injected && fs.fstatSync(fd).isDirectory()) {
            assert.notEqual(fs.readFileSync(hookPath, "utf8"), original);
            injected = true;
            throw fault;
          }
          sync(fd);
        });
      }
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      await assert.rejects(
        installCodexHooks({ codexHome: home, codexExe: exe, hookCommand: "test hook" }),
        (error) => error === fault,
      );
      assert.equal(fs.readFileSync(hookPath, "utf8"), original);
    },
  );
}

nodeTest(
  "Codex installer reclaims a dead lock and fsyncs the directory while serializing installs",
  { timeout: 9000 },
  async (t) => {
    const home = harnessTempDir(t);
    const exe = executable(t, hookInstallerFixture);
    const originalSync = fs.fsyncSync;
    let syncedDirectory = false;
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      syncedDirectory ||= fs.fstatSync(fd).isDirectory();
      originalSync(fd);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    fs.writeFileSync(path.join(home, "test-config.json"), '{"features":{},"hooks":{"state":{}}}');
    const lock = path.join(home, ".pi-intercom-hooks.lock");
    fs.writeFileSync(lock, "2147483647\n1\n");
    const options = { codexHome: home, codexExe: exe, hookCommand: "test hook" };
    const first = installCodexHooks(options);
    const second = installCodexHooks(options);
    assert.deepEqual(
      (await Promise.allSettled([first, second])).map(({ status }) => status),
      ["fulfilled", "fulfilled"],
    );
    assert.equal(fs.existsSync(lock), false);
    assert.ok(
      Object.hasOwn(record(record(readJson(path.join(home, "hooks.json")))["hooks"]), "Stop"),
    );
    if (fs.constants.O_DIRECTORY > 0) {
      assert.equal(syncedDirectory, true);
    }
  },
);
