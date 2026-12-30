import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { isRecord } from "../../src/shared/unknown.ts";

const repo = resolve(import.meta.dirname, "../..");
const version = "0.1.2";
const commit = "a".repeat(40);
const previous = "b".repeat(40);
const packagePath = "node_modules/@fitchmultz/pi-subagents";
const bridge = "dist/pi-intercom/bridge.js";
const mac = { skip: process.platform !== "darwin" };

function writable(dir: string): void {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      writable(join(dir, entry.name));
    }
  }
}

function readPlist(path: string) {
  const data: unknown = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }),
  );
  assert.ok(isRecord(data));
  return data;
}

function programArguments(path: string): readonly unknown[] {
  const args = readPlist(path)["ProgramArguments"];
  assert.ok(Array.isArray(args));
  return args;
}

function fixture(t: TestContext) {
  const home = fs.mkdtempSync("/tmp/ic-activate-");
  t.after(() => {
    writable(home);
    fs.rmSync(home, { recursive: true });
  });
  const bin = join(home, "bin");
  const root = join(home, "consumer", packagePath);
  const runtime = join(home, "runtime");
  const calls = join(home, "calls");
  const plist = join(home, "Library/LaunchAgents/com.fitchmultz.pi-intercom-bridge.plist");
  const releases = join(home, ".pi/intercom-bridge-releases");
  const old = join(releases, "git-old");
  const oldPackage = join(old, packagePath);
  const manifest = JSON.stringify({
    type: "module",
    name: "@fitchmultz/pi-subagents",
    version,
    dependencies: { semver: "^7" },
  });
  fs.mkdirSync(bin);
  fs.cpSync(join(repo, "dist"), join(root, "dist"), { recursive: true });
  fs.cpSync(join(repo, "node_modules/semver"), join(root, "node_modules/semver"), {
    recursive: true,
  });
  fs.writeFileSync(join(root, "package.json"), manifest);
  fs.writeFileSync(join(root, ".git-commit"), commit);
  fs.writeFileSync(calls, "");
  // No inherited PATH: even a missing fixture command cannot reach the workstation LaunchAgent.
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    PI_INTERCOM_RUNTIME_DIR: runtime,
    PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    CALLS: calls,
    TEST_PID: String(process.pid),
    PLIST: plist,
  };
  function command(name: string, script: string) {
    fs.writeFileSync(
      join(bin, name),
      `#!/bin/sh\nset -eu\necho '${name}' "$@" >> "$CALLS"\n${script}\n`,
      { mode: 0o700 },
    );
  }
  function agent(
    options = ["--config", join(home, "config & keys.json")],
    node = process.execPath,
  ) {
    fs.symlinkSync("/usr/bin/plutil", join(bin, "plutil"));
    fs.mkdirSync(dirname(plist), { recursive: true });
    fs.mkdirSync(dirname(join(oldPackage, bridge)), { recursive: true });
    fs.writeFileSync(join(oldPackage, "package.json"), manifest);
    fs.writeFileSync(join(oldPackage, bridge), "");
    fs.writeFileSync(join(old, ".git-commit"), previous);
    const args = [node, join(oldPackage, bridge), ...options];
    const data = {
      Label: "com.fitchmultz.pi-intercom-bridge",
      ProgramArguments: args,
      WorkingDirectory: oldPackage,
      KeepAlive: true,
    };
    const bytes = execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
      input: JSON.stringify(data),
    });
    fs.writeFileSync(plist, bytes, { mode: 0o640 });
    command(
      "launchctl",
      `case "$1" in
      print)
        if [ -n "$PRINT_ERROR" ] && [ ! -f "$HOME/bootstrapped" ]; then exit "$PRINT_ERROR"; fi
        script=$(plutil -extract ProgramArguments.1 raw "$PLIST")
        cwd=$(plutil -extract WorkingDirectory raw "$PLIST")
        printf 'state = running\\npid = %s\\narguments = {\\n  node\\n  %s\\n}\\nworking directory = %s\\n' "$TEST_PID" "\${LOADED:-$script}" "$cwd" ;;
      bootout) [ "$2" = --wait ] ;;
      bootstrap)
        [ "$3" = "$PLIST" ]
        if [ -n "$FAIL_NEW" ] && [ "$(plutil -extract WorkingDirectory raw "$PLIST")" != "$OLD" ]; then
          echo 'failed to load new job' >&2; exit 1
        fi
        : > "$HOME/bootstrapped" ;;
      *) exit 99 ;;
    esac`,
    );
    Object.assign(env, { OLD: oldPackage, FAIL_NEW: "", PRINT_ERROR: "" });
    command("ps", 'echo "$TEST_PID $ARGV_REF"');
    command(
      "lsof",
      'if [ -n "${CONCURRENT_PRUNE:-}" ]; then /bin/rmdir "$CONCURRENT_PRUNE"; fi\necho "n$OPEN_REF"',
    );
    return { bytes, args };
  }
  function stubBroker(output: string) {
    fs.writeFileSync(
      join(root, "dist/pi-intercom/broker/broker.js"),
      `
      import { appendFileSync } from 'node:fs';
      appendFileSync(process.env.CALLS, 'broker ' + process.argv.slice(2).join(' ') + '\\n');
      console.log(${JSON.stringify(output)});`,
    );
  }
  async function run(status: number, ...args: string[]) {
    const child = spawn(process.execPath, [join(root, "dist/pi-intercom/activate.js"), ...args], {
      env,
      cwd: home,
      stdio: "pipe",
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      out += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      err += data;
    });
    await once(child, "close");
    assert.equal(child.exitCode, status, out + err);
    const result: unknown = JSON.parse(out);
    assert.ok(isRecord(result) && isRecord(result["bridge"]) && isRecord(result["broker"]));
    return { bridge: result["bridge"], broker: result["broker"] };
  }
  return {
    home,
    root,
    runtime,
    env,
    plist,
    releases,
    old,
    oldPackage,
    agent,
    stubBroker,
    run,
    calls: () => fs.readFileSync(calls, "utf8"),
    reset: () => fs.writeFileSync(calls, ""),
  };
}

nodeTest(
  "activation uses the compiled --upgrade entry and leaves an idle broker stopped",
  async (t) => {
    const f = fixture(t);
    const idle = await f.run(0, "--json", "--commit", commit);
    assert.equal(idle.broker["status"], "skipped");
    assert.equal(idle.bridge["status"], "skipped");
    assert.equal(fs.existsSync(join(f.runtime, "broker.sock")), false);
    const live = { version, commit, previousVersion: "0.1.1", pid: 512 };
    f.stubBroker(JSON.stringify({ ...live, status: "upgraded" }));
    const { broker } = await f.run(0);
    assert.deepEqual(broker, {
      status: "updated",
      detail: "Upgraded Intercom broker.",
      version,
      commit,
      previous_version: "0.1.1",
      pid: 512,
    });
    f.stubBroker(JSON.stringify({ ...live, status: "up-to-date", previousVersion: version }));
    assert.equal((await f.run(0, "--json", "--strict")).broker["status"], "unchanged");
    assert.equal(f.calls(), "broker --upgrade\nbroker --upgrade\n");
  },
);

nodeTest("a mismatched live broker or invalid upgrade response fails with JSON", async (t) => {
  const f = fixture(t);
  f.stubBroker(
    JSON.stringify({
      status: "up-to-date",
      version,
      commit: previous,
      previousVersion: version,
      pid: 311,
    }),
  );
  const { broker } = await f.run(1, "--json");
  assert.equal(broker["status"], "failed");
  assert.equal(broker["commit"], previous);
  f.stubBroker(`upgraded (${version} @ ${commit})`);
  assert.equal((await f.run(1, "--json")).broker["status"], "failed");
  f.reset();
  await f.run(1, "--json", "--commit", previous);
  await f.run(1, "--json", "--commit", "../../invalid");
  assert.equal(f.calls(), "");
});

nodeTest(
  "check probes only broker_status, reports observed drift, never starts or repairs a broker",
  async (t) => {
    const f = fixture(t);
    f.stubBroker("unexpected upgrade");
    assert.equal((await f.run(0, "--check", "--json")).broker["status"], "skipped");
    assert.equal(fs.existsSync(f.runtime), false);
    fs.mkdirSync(f.runtime);
    const socket = join(f.runtime, "broker.sock");
    const requests: unknown[] = [];
    const server = createServer((client) => {
      client.on(
        "data",
        createMessageReader(
          (request) => {
            requests.push(request);
            writeMessage(client, { type: "broker_status", pid: process.pid, version, commit });
          },
          (error) => assert.fail(error.message),
        ),
      );
    });
    server.listen(socket);
    await once(server, "listening");
    t.after(() => server.close());
    const ok = await f.run(0, "--check", "--json", "--strict");
    assert.equal(ok.broker["status"], "ok");
    assert.equal(ok.broker["pid"], process.pid);
    const drift = await f.run(1, "--check", "--json", "--commit", previous, "--strict");
    assert.equal(drift.broker["status"], "failed");
    assert.equal(drift.broker["commit"], commit);
    assert.deepEqual(requests, [{ type: "broker_status" }, { type: "broker_status" }]);
    assert.equal(f.calls(), "");
    assert.deepEqual(fs.readdirSync(f.runtime), ["broker.sock"]);
  },
);

nodeTest("check rejects an invalid broker socket and a live PID without a socket", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.runtime);
  const sock = join(f.runtime, "broker.sock");
  fs.writeFileSync(sock, "unexpected");
  assert.equal((await f.run(1, "--check", "--json")).broker["status"], "failed");
  assert.equal(fs.readFileSync(sock, "utf8"), "unexpected");
  fs.unlinkSync(sock);
  fs.writeFileSync(join(f.runtime, "broker.pid"), `${process.pid}\nversion ${version}\n`);
  assert.equal((await f.run(1, "--check", "--json")).broker["pid"], process.pid);
});

nodeTest(
  "macOS pins an immutable release, preserves plist arguments and verifies the loaded build without reloading",
  mac,
  async (t) => {
    const f = fixture(t);
    const { args } = f.agent();
    const { bridge: pin } = await f.run(0, "--json", "--strict");
    assert.equal(pin["status"], "updated");
    assert.equal(pin["previous_commit"], previous);
    assert.equal(pin["loaded_commit"], commit);
    assert.equal(pin["loaded_version"], version);
    assert.ok(typeof pin["release_dir"] === "string");
    assert.match(pin["release_dir"], new RegExp(`/git-0\\.1\\.2-${commit}-\\d{8}$`));
    const pkg = join(pin["release_dir"], packagePath);
    const script = join(pkg, bridge);
    assert.equal(fs.statSync(pin["release_dir"]).mode & 0o777, 0o500);
    assert.equal(fs.statSync(script).mode & 0o777, 0o400);
    assert.equal(fs.readFileSync(join(pin["release_dir"], ".git-commit"), "utf8"), `${commit}\n`);
    assert.equal(fs.statSync(f.plist).mode & 0o777, 0o640);
    const updated = readPlist(f.plist);
    assert.deepEqual(updated["ProgramArguments"], [args[0], script, ...args.slice(2)]);
    assert.equal(updated["WorkingDirectory"], pkg);
    assert.equal(updated["KeepAlive"], true);
    assert.match(
      f.calls(),
      /launchctl bootout --wait .*\nlaunchctl bootstrap .*\nlaunchctl print /,
    );
    f.reset();
    const stamp = fs.statSync(f.plist).mtimeMs;
    const check = await f.run(0, "--check", "--json", "--commit", commit);
    assert.equal(check.bridge["status"], "ok");
    assert.equal(check.bridge["loaded_commit"], commit);
    assert.equal(check.bridge["loaded_version"], version);
    const same = await f.run(0, "--json");
    assert.equal(same.bridge["status"], "unchanged");
    assert.equal(same.bridge["loaded_commit"], commit);
    assert.equal(fs.statSync(f.plist).mtimeMs, stamp);
    assert.doesNotMatch(f.calls(), /bootout|bootstrap/);
  },
);

nodeTest(
  "an npm consumer's hoisted dependencies are copied into the isolated bridge release",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent();
    const modules = join(f.home, "consumer/node_modules");
    const linked = join(f.home, "linked/node_modules");
    fs.mkdirSync(linked, { recursive: true });
    fs.renameSync(join(f.root, "node_modules/semver"), join(linked, "semver"));
    fs.symlinkSync(join(linked, "semver"), join(modules, "semver"), "dir");
    fs.rmdirSync(join(f.root, "node_modules"));
    // Exercise transitive resolution without copying the consumer's unrelated packages.
    const manifest = join(modules, "semver/package.json");
    const data: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.ok(isRecord(data));
    fs.writeFileSync(manifest, JSON.stringify({ ...data, dependencies: { ws: "^8" } }));
    // Only the real package directory can resolve this sibling.
    fs.cpSync(join(repo, "node_modules/ws"), join(linked, "ws"), { recursive: true });
    fs.mkdirSync(join(modules, "unrelated"));
    const { bridge: pin } = await f.run(0, "--json");
    assert.ok(typeof pin["release_dir"] === "string");
    const staged = join(pin["release_dir"], "node_modules");
    assert.ok(fs.lstatSync(join(staged, "semver")).isDirectory());
    assert.ok(fs.statSync(join(staged, "semver/functions/compare.js")).isFile());
    assert.ok(fs.statSync(join(staged, "ws/package.json")).isFile());
    assert.equal(fs.existsSync(join(staged, "unrelated")), false);
    assert.equal((await f.run(0, "--check", "--json")).bridge["status"], "ok");
  },
);

nodeTest(
  "moving the LaunchAgent preserves both forms of relative config and audit paths",
  mac,
  async (t) => {
    for (const inlineConfig of [true, false]) {
      const f = fixture(t);
      const config = "../config & keys.json";
      const audit = "logs/audit.jsonl";
      f.agent(
        inlineConfig
          ? [`--config=${config}`, "--audit", audit]
          : ["--config", config, `--audit=${audit}`],
      );
      const { bridge: pin } = await f.run(0, "--json");
      assert.ok(typeof pin["release_dir"] === "string");
      const updated = readPlist(f.plist);
      const args = [process.execPath, join(pin["release_dir"], packagePath, bridge)];
      const configPath = join(f.oldPackage, config);
      const auditPath = join(f.oldPackage, audit);
      assert.deepEqual(
        updated["ProgramArguments"],
        inlineConfig
          ? [...args, `--config=${configPath}`, "--audit", auditPath]
          : [...args, "--config", configPath, `--audit=${auditPath}`],
      );
      assert.equal(updated["WorkingDirectory"], join(pin["release_dir"], packagePath));
    }
  },
);

nodeTest(
  "check detects a missing bridge import without repairing it, then activation repairs the same pin",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent();
    const first = (await f.run(0, "--json")).bridge["release_dir"];
    assert.ok(typeof first === "string");
    const imported = join(first, packagePath, "dist/pi-intercom/bridge-admission.js");
    fs.chmodSync(dirname(imported), 0o700);
    fs.unlinkSync(imported);
    fs.chmodSync(dirname(imported), 0o500);
    f.reset();
    const drift = await f.run(1, "--check", "--json", "--strict");
    assert.equal(drift.bridge["status"], "failed");
    assert.equal(drift.bridge["commit"], commit);
    assert.equal(drift.bridge["loaded_commit"], commit);
    assert.match(String(drift.bridge["detail"]), /bridge-admission\.js/);
    assert.equal(fs.existsSync(imported), false);
    assert.match(f.calls(), /^launchctl print [^\n]+\n$/);
    const repaired = await f.run(0, "--json");
    assert.equal(repaired.bridge["status"], "updated");
    assert.equal(repaired.bridge["release_dir"], first);
    assert.equal(fs.statSync(imported).mode & 0o777, 0o400);
    assert.equal((await f.run(0, "--check", "--json")).bridge["status"], "ok");
  },
);

nodeTest(
  "read-only check separates the plist pin from the live launchd release and honors --no-bridge",
  mac,
  async (t) => {
    const f = fixture(t);
    const { bytes } = f.agent();
    f.stubBroker(JSON.stringify({ status: "not-running", version }));
    const loaded = join(f.home, "loaded");
    fs.mkdirSync(join(loaded, packagePath), { recursive: true });
    fs.writeFileSync(join(loaded, ".git-commit"), commit);
    fs.copyFileSync(join(f.root, "package.json"), join(loaded, packagePath, "package.json"));
    f.env["LOADED"] = join(loaded, packagePath, bridge);
    const { bridge: drift } = await f.run(1, "--check", "--json", "--strict");
    assert.equal(drift["status"], "failed");
    assert.equal(drift["commit"], previous);
    assert.equal(drift["loaded_commit"], commit);
    assert.equal(drift["loaded_version"], version);
    assert.equal(drift["pid"], process.pid);
    assert.deepEqual(fs.readFileSync(f.plist), bytes);
    assert.deepEqual(fs.readdirSync(f.releases), ["git-old"]);
    assert.match(f.calls(), /^launchctl print [^\n]+\n$/);
    f.reset();
    assert.equal((await f.run(0, "--check", "--json", "--no-bridge")).bridge["status"], "skipped");
    assert.equal((await f.run(0, "--json", "--no-bridge")).bridge["status"], "skipped");
    assert.equal(f.calls(), "broker --upgrade\n");
  },
);

nodeTest(
  "strict inspection distinguishes a launchctl error from a missing job and repairs only on activation",
  mac,
  async (t) => {
    const f = fixture(t);
    const { bytes } = f.agent();
    fs.writeFileSync(join(f.old, ".git-commit"), commit);
    f.env["PRINT_ERROR"] = "5";
    const error = await f.run(1, "--check", "--strict", "--json");
    assert.match(String(error.bridge["detail"]), /Cannot inspect/);
    f.env["PRINT_ERROR"] = "113";
    const missing = await f.run(1, "--check", "--strict", "--json");
    assert.equal(missing.bridge["commit"], commit);
    assert.equal(missing.bridge["pid"], null);
    assert.doesNotMatch(f.calls(), /bootout|bootstrap/);
    const repaired = await f.run(0, "--strict", "--json");
    assert.equal(repaired.bridge["status"], "updated");
    assert.equal(repaired.bridge["loaded_commit"], commit);
    assert.equal(repaired.bridge["release_dir"], f.old);
    assert.deepEqual(fs.readFileSync(f.plist), bytes);
    assert.match(
      f.calls(),
      /launchctl bootout --wait .*\nlaunchctl bootstrap .*\nlaunchctl print /,
    );
  },
);

nodeTest("activation repairs a missing previous release or unreadable manifest", mac, async (t) => {
  const f = fixture(t);
  const { bytes } = f.agent();
  fs.rmSync(f.old, { recursive: true });
  assert.equal((await f.run(1, "--check", "--json")).bridge["status"], "failed");
  assert.deepEqual(fs.readFileSync(f.plist), bytes);
  const repaired = await f.run(0, "--json");
  assert.equal(repaired.bridge["status"], "updated");
  assert.equal(repaired.bridge["loaded_commit"], commit);
  assert.equal(repaired.bridge["previous_version"], null);
  fs.writeFileSync(f.plist, bytes);
  fs.mkdirSync(f.oldPackage, { recursive: true });
  fs.writeFileSync(join(f.oldPackage, "package.json"), "{");
  const broken = await f.run(0, "--json");
  assert.equal(broken.bridge["status"], "updated");
  assert.equal(broken.bridge["release_dir"], repaired.bridge["release_dir"]);
});

nodeTest(
  "activation replaces a damaged same-day pin only after staging a valid copy",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent();
    const first = (await f.run(0, "--json")).bridge["release_dir"];
    assert.ok(typeof first === "string");
    const manifest = join(first, packagePath, "package.json");
    fs.chmodSync(manifest, 0o600);
    fs.writeFileSync(manifest, "{");
    const damaged = fs.statSync(first).ino;
    f.reset();
    const script = join(f.root, bridge);
    fs.renameSync(script, `${script}.missing`);
    assert.equal((await f.run(1, "--json")).bridge["status"], "failed");
    assert.equal(fs.statSync(first).ino, damaged);
    assert.equal(f.calls(), "");
    fs.renameSync(`${script}.missing`, script);
    const repaired = (await f.run(0, "--json")).bridge;
    assert.equal(repaired["release_dir"], first);
    assert.equal(repaired["loaded_commit"], commit);
    assert.equal(repaired["loaded_version"], version);
    assert.notEqual(fs.statSync(first).ino, damaged);
    assert.equal(fs.statSync(manifest).mode & 0o777, 0o400);
    assert.equal((await f.run(0, "--json", "--check")).bridge["status"], "ok");
  },
);

nodeTest(
  "a failed reload rolls back the exact binary plist and restarts the prior job",
  mac,
  async (t) => {
    const f = fixture(t);
    const { bytes } = f.agent();
    f.env["FAIL_NEW"] = "yes";
    const result = await f.run(1, "--json");
    assert.equal(result.bridge["status"], "failed");
    assert.match(String(result.bridge["detail"]), /failed to load new job/);
    assert.doesNotMatch(String(result.bridge["detail"]), /rollback failed/);
    assert.deepEqual(fs.readFileSync(f.plist), bytes);
    assert.equal(fs.statSync(f.plist).mode & 0o777, 0o640);
    assert.match(
      f.calls(),
      /launchctl bootout --wait .*\nlaunchctl bootstrap .*\nlaunchctl print /,
    );
    assert.equal(result.broker["status"], "skipped");
  },
);

nodeTest("staging rejects external symlinks before publication or chmod", mac, async (t) => {
  const f = fixture(t);
  const { bytes } = f.agent();
  const outside = join(f.home, "outside");
  fs.mkdirSync(outside, { mode: 0o750 });
  fs.symlinkSync(outside, join(f.root, "node_modules/external"));
  const result = await f.run(1, "--json");
  assert.match(String(result.bridge["detail"]), /symlink points outside/);
  assert.deepEqual(fs.readFileSync(f.plist), bytes);
  assert.deepEqual(fs.readdirSync(f.releases), ["git-old"]);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o750);
  assert.equal(f.calls(), "");
});

nodeTest(
  "activation repairs a stale non-bare Node path and preserves valid bare commands",
  mac,
  async (t) => {
    const stale = "/nonexistent/node-for-bridge";
    const f = fixture(t);
    f.agent([], stale);
    const { bridge: initial } = await f.run(0, "--json");
    assert.equal(initial["status"], "updated");
    assert.equal(programArguments(f.plist)[0], process.execPath);
    assert.equal((await f.run(0, "--check", "--json")).bridge["status"], "ok");

    const updated = {
      ...readPlist(f.plist),
      ProgramArguments: [stale, ...programArguments(f.plist).slice(1)],
    };
    fs.writeFileSync(
      f.plist,
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify(updated),
      }),
    );
    const drift = await f.run(1, "--check", "--json");
    assert.equal(drift.bridge["status"], "failed");
    assert.match(String(drift.bridge["detail"]), /Node executable/);
    const repaired = await f.run(0, "--json");
    assert.equal(repaired.bridge["status"], "updated");
    assert.equal(programArguments(f.plist)[0], process.execPath);

    const bare = fixture(t);
    bare.agent([], "node");
    const { bridge: barePin } = await bare.run(0, "--json");
    assert.equal(barePin["status"], "updated");
    assert.equal(programArguments(bare.plist)[0], "node");
    assert.equal((await bare.run(0, "--check", "--json")).bridge["status"], "ok");
  },
);

nodeTest(
  "activation resolves relative config, audit, and node paths against / when WorkingDirectory is omitted",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent(["--config", "etc/bridge.json", "--audit=var/log/bridge.log"], "./missing/node");
    const withoutCwd = { ...readPlist(f.plist) };
    delete withoutCwd["WorkingDirectory"];
    fs.writeFileSync(
      f.plist,
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify(withoutCwd),
      }),
    );
    const { bridge: pinned } = await f.run(0, "--json");
    assert.equal(pinned["status"], "updated");
    assert.ok(typeof pinned["release_dir"] === "string");
    const args = programArguments(f.plist);
    assert.equal(args[0], process.execPath);
    assert.equal(args[1], join(pinned["release_dir"], packagePath, bridge));
    assert.deepEqual(args.slice(2), [
      "--config",
      "/etc/bridge.json",
      "--audit=/var/log/bridge.log",
    ]);

    const bare = fixture(t);
    bare.agent(["--config=etc/bridge.json", "--audit", "var/log/bridge.log"], "node");
    const bareWithoutCwd = { ...readPlist(bare.plist) };
    delete bareWithoutCwd["WorkingDirectory"];
    fs.writeFileSync(
      bare.plist,
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify(bareWithoutCwd),
      }),
    );
    const { bridge: barePinned } = await bare.run(0, "--json");
    assert.equal(barePinned["status"], "updated");
    const bareArgs = programArguments(bare.plist);
    assert.equal(bareArgs[0], "node");
    assert.deepEqual(bareArgs.slice(2), [
      "--config=/etc/bridge.json",
      "--audit",
      "/var/log/bridge.log",
    ]);

    // Absolute node and config paths containing ".." must not be lexically collapsed across symlinks.
    const sym = fixture(t);
    const targetParent = join(sym.home, "real-parent");
    const targetChild = join(targetParent, "child");
    fs.mkdirSync(targetChild, { recursive: true });
    fs.symlinkSync(process.execPath, join(targetParent, "node-bin"));
    fs.symlinkSync(targetChild, join(sym.home, "sym-link"));
    const dottedNode = `${join(sym.home, "sym-link")}/../node-bin`;
    const dottedConfig = `${join(sym.home, "sym-link")}/../config.json`;
    sym.agent(["--config", dottedConfig], dottedNode);
    const { bridge: symPinned } = await sym.run(0, "--json");
    assert.equal(symPinned["status"], "updated");
    const symArgs = programArguments(sym.plist);
    assert.equal(symArgs[0], dottedNode);
    assert.deepEqual(symArgs.slice(2), ["--config", dottedConfig]);

    // Relative node path containing "symlink/.." must also preserve kernel path traversal.
    const relSym = fixture(t);
    const relParent = join(relSym.home, "rel-parent");
    const relChild = join(relParent, "child");
    fs.mkdirSync(relChild, { recursive: true });
    fs.symlinkSync(process.execPath, join(relParent, "node-bin"));
    relSym.agent([], "sym-link/../node-bin");
    fs.symlinkSync(relChild, join(relSym.oldPackage, "sym-link"));
    const { bridge: relPinned } = await relSym.run(0, "--json");
    assert.equal(relPinned["status"], "updated");
    assert.equal(programArguments(relSym.plist)[0], `${relSym.oldPackage}/sym-link/../node-bin`);

    // Relative WorkingDirectory in plist is rooted against "/" without lexical collapse.
    const relCwd = fixture(t);
    const relWorkingDir = relSym.oldPackage.replace(/^\/+/, "");
    relCwd.agent(["--config", "etc/bridge.json"], "sym-link/../node-bin");
    const withRelCwd = { ...readPlist(relCwd.plist), WorkingDirectory: relWorkingDir };
    fs.writeFileSync(
      relCwd.plist,
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify(withRelCwd),
      }),
    );
    const { bridge: relCwdPinned } = await relCwd.run(0, "--json");
    assert.equal(relCwdPinned["status"], "updated");
    const relCwdArgs = programArguments(relCwd.plist);
    assert.equal(relCwdArgs[0], `/${relWorkingDir}/sym-link/../node-bin`);
    assert.deepEqual(relCwdArgs.slice(2), ["--config", `/${relWorkingDir}/etc/bridge.json`]);
  },
);

nodeTest("pruning removes abandoned stages without touching active publishers", mac, async (t) => {
  const f = fixture(t);
  f.agent();
  const orphan = join(f.releases, ".stage-AbCdEf");
  const crashed = join(f.releases, `.stage-${process.pid + 1}-AbCdEf`);
  const active = join(f.releases, `.stage-${process.pid}-AbCdEf`);
  const recent = join(f.releases, ".stage-XyZ123");
  const referenced = join(f.releases, ".stage-inUse1");
  const concurrent = join(f.releases, ".stage-alsoOld");
  for (const stage of [orphan, crashed, active, recent, referenced, concurrent]) {
    fs.mkdirSync(stage, { mode: 0o500 });
    if (stage !== recent && stage !== crashed) {
      fs.utimesSync(stage, 1, 1);
    }
  }
  f.env["ARGV_REF"] = "";
  f.env["OPEN_REF"] = join(referenced, "package.json");
  f.env["CONCURRENT_PRUNE"] = concurrent;
  assert.equal((await f.run(0, "--json")).bridge["pruned"], 2);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(crashed), false);
  assert.equal(fs.existsSync(concurrent), false);
  for (const stage of [active, recent, referenced]) {
    assert.equal(fs.existsSync(stage), true);
  }
});

nodeTest(
  "pruning keeps three prior releases and releases referenced by open files or argv",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent();
    for (const [i, name] of [
      "git-discard",
      "npm-open",
      "published-argv",
      "git-retain1",
      "git-retain2",
    ].entries()) {
      const dir = join(f.releases, name);
      fs.mkdirSync(dir, { mode: 0o500 });
      fs.utimesSync(dir, i + 1, i + 1);
    }
    f.env["ARGV_REF"] = join(f.releases, "published-argv", "script.js");
    // No open-file inventory: the fake lsof exits nonzero under set -u.
    assert.equal((await f.run(0, "--json")).bridge["pruned"], 0);
    assert.equal(fs.existsSync(join(f.releases, "git-discard")), true);
    f.env["OPEN_REF"] = join(f.releases, "npm-open", "resource");
    const { bridge: pin } = await f.run(0, "--json");
    assert.equal(pin["pruned"], 1);
    assert.deepEqual(
      fs
        .readdirSync(f.releases)
        .filter((name) => !name.startsWith("git-0."))
        .sort((a, b) => a.localeCompare(b)),
      ["git-old", "git-retain1", "git-retain2", "npm-open", "published-argv"],
    );
    assert.match(f.calls(), /ps -Aww .*\nlsof -nP /);
  },
);

nodeTest(
  "pruning excludes damaged copies from retention and removes unreferenced ones",
  mac,
  async (t) => {
    const f = fixture(t);
    f.agent();
    const damagedReferenced = "git-old.damaged-reference";
    const damagedUnused = "git-keep.damaged-orphan";
    for (const [name, time] of [
      ["git-discard", 10],
      ["git-keep1", 20],
      ["git-keep2", 30],
      [damagedReferenced, 100],
      [damagedUnused, 200],
    ] as const) {
      const dir = join(f.releases, name);
      fs.mkdirSync(dir, { mode: 0o500 });
      fs.utimesSync(dir, time, time);
    }
    fs.utimesSync(f.old, 40, 40);
    f.env["ARGV_REF"] = "";
    f.env["OPEN_REF"] = join(f.releases, damagedReferenced, "package.json");
    const { bridge: pin } = await f.run(0, "--json");
    assert.equal(pin["pruned"], 2);
    assert.equal(fs.existsSync(join(f.releases, "git-discard")), false);
    assert.equal(fs.existsSync(join(f.releases, damagedUnused)), false);
    for (const kept of ["git-old", "git-keep1", "git-keep2", damagedReferenced]) {
      assert.equal(fs.existsSync(join(f.releases, kept)), true, kept);
    }
  },
);
