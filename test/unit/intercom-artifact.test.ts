import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { parseSync, Visitor } from "oxc-parser";
import { brokerLaunchArgs } from "../../src/pi-intercom/broker/artifact.ts";
import { readBrokerStatus } from "../../src/pi-intercom/broker/spawn.ts";
import { json, record } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { isolateUpgrade, stopReplacement } from "../support/pi-intercom-broker-upgrade-fixture.ts";
import { preloadFlags, runNode, waitForBrokerOutput } from "../support/pi-intercom-broker.ts";

const old = "a".repeat(40);
const installed = "b".repeat(40);
const future = "c".repeat(40);
const entry = "dist/pi-intercom/broker/broker.js";
const activation = "dist/pi-intercom/activate.js";
const version = "0.1.0";
const dependency = "node_modules/semver/internal/debug.js";

function release(t: TestContext, commit: string, ver: string): string {
  const home = process.env["HOME"];
  assert.ok(home !== undefined && home !== "");
  const directory = mkdtempDisposableSync(join(home, "pkg-"));
  deferCleanup(t, () => directory.remove());
  const root = realpathSync(directory.path);
  cpSync(resolve("dist"), join(root, "dist"), { recursive: true });
  cpSync(resolve("node_modules/semver"), join(root, "node_modules/semver"), {
    recursive: true,
  });
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version: ver }));
  writeFileSync(join(root, ".git-commit"), `${commit}\n`);
  return root;
}

async function activate(root: string, ...args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await runNode(process.execPath, [
    join(root, activation),
    "--json",
    "--strict",
    "--no-bridge",
    ...args,
  ]);
  return record(json(stdout)["broker"]);
}

async function rejectedCheck(root: string, expectedCommit: string): Promise<void> {
  await assert.rejects(activate(root, "--check", "--commit", expectedCommit), (error: unknown) => {
    const details = record(error);
    assert.equal(details["code"], 1);
    const stdout = details["stdout"];
    assert.equal(typeof stdout, "string");
    const broker = record(json(String(stdout))["broker"]);
    assert.equal(broker["status"], "failed");
    assert.equal(broker["commit"], old);
    assert.equal(broker["equivalent_to"], undefined);
    return true;
  });
}

async function fixture(t: TestContext, proof: boolean, nextVersion = version) {
  const agent = isolateUpgrade(t);
  setTestEnv(t, {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    NODE_NO_WARNINGS: "1",
    NODE_OPTIONS: "",
    NODE_DEBUG: "",
  });
  const before = release(t, old, version);
  const after = release(t, installed, nextVersion);
  const args = [join(before, entry)];
  const broker = spawn(process.execPath, proof ? brokerLaunchArgs(process.execPath, args) : args, {
    cwd: before,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(broker, "exit");
  deferCleanup(t, async () => {
    if (broker.exitCode === null && broker.signalCode === null) {
      broker.kill("SIGTERM");
    }
    await exited;
  });
  await waitForBrokerOutput(broker, "broker started");
  if (proof) {
    await waitFor(async () => (await readBrokerStatus()).artifact !== undefined, "startup proof");
  }
  const status = await readBrokerStatus();
  assert.equal(status.pid, broker.pid);
  assert.equal(status.commit, old);
  assert.equal(status.artifact !== undefined, proof);
  return { before, after, broker, agent, status };
}

function changedBroker(root: string): void {
  const path = join(root, entry);
  const before = readFileSync(path, "utf8");
  assert.match(before, /Intercom broker started/);
  writeFileSync(path, before.replace("Intercom broker started", "Changed broker started"));
}

function changedDependency(root: string): void {
  const path = join(root, dependency);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
  const before = statSync(path);
  const source = readFileSync(path, "utf8");
  assert.match(source, /NODE_DEBUG/);
  writeFileSync(path, source.replaceAll("NODE_DEBUG", "NODE_DEBVG"));
  utimesSync(path, 1_700_000_000, 1_700_000_000);
  const after = statSync(path);
  assert.equal(before.ino, after.ino);
  assert.equal(before.size, after.size);
  assert.equal(before.mtimeMs, after.mtimeMs);
}

nodeTest(
  "activation retains an equivalent broker and its SHA, but --upgrade still forces the commit",
  async (t) => {
    const f = await fixture(t, true);
    const exact = await activate(f.before, "--check");
    assert.equal(exact["commit"], old);
    assert.equal(exact["equivalent_to"], undefined);
    await rejectedCheck(f.after, future);
    const check = await activate(f.after, "--check");
    assert.equal(check["status"], "ok");
    assert.equal(check["pid"], f.status.pid);
    assert.equal(check["commit"], old);
    assert.equal(check["equivalent_to"], installed);
    const unchanged = await activate(f.after);
    assert.equal(unchanged["status"], "unchanged");
    assert.equal(unchanged["pid"], f.status.pid);
    assert.equal(unchanged["commit"], old);
    assert.equal(unchanged["equivalent_to"], installed);
    const output = await runNode(process.execPath, [join(f.after, entry), "--upgrade"]);
    const upgrade = json(output.stdout);
    const running = await readBrokerStatus();
    stopReplacement(t, running.pid);
    assert.equal(upgrade["status"], "upgraded");
    assert.equal(running.commit, installed);
    assert.notEqual(running.pid, f.status.pid);
    await waitFor(async () => (await readBrokerStatus()).artifact !== undefined, "successor proof");
    const same = await activate(f.after);
    assert.equal(same["status"], "unchanged");
    assert.equal(same["commit"], installed);
    assert.equal(same["equivalent_to"], undefined);
  },
);

for (const difference of [
  "code",
  "dependency",
  "version",
  "unproven",
  "stale",
  "launcher",
  "environment",
]) {
  nodeTest(
    `activation replaces the broker on ${difference} differences or uncertainty`,
    async (t) => {
      const f = await fixture(
        t,
        difference !== "unproven",
        difference === "version" ? "0.1.1" : version,
      );
      if (difference === "code" || difference === "stale") {
        changedBroker(f.after);
      }
      if (difference === "dependency") {
        changedDependency(f.after);
      }
      if (difference === "stale") {
        changedBroker(f.before);
        writeFileSync(join(f.before, ".git-commit"), `${installed}\n`);
        const stillRunning = await readBrokerStatus();
        assert.equal(stillRunning.artifact, f.status.artifact);
        assert.equal(stillRunning.commit, old);
      }
      if (difference === "launcher") {
        const dir = join(f.agent, "intercom");
        mkdirSync(dir);
        writeFileSync(
          join(dir, "config.json"),
          JSON.stringify({ brokerArgs: ["--trace-warnings"] }),
        );
      }
      if (difference === "environment") {
        setTestEnv(t, { NODE_DEBUG: "different-runtime-setting" });
      }
      await rejectedCheck(f.after, installed);
      const activated = await activate(f.after);
      const running = await readBrokerStatus();
      stopReplacement(t, running.pid);
      assert.equal(activated["status"], "updated");
      assert.equal(activated["pid"], running.pid);
      assert.equal(activated["commit"], installed);
      assert.equal(activated["equivalent_to"], undefined);
      assert.notEqual(running.pid, f.status.pid);
    },
  );
}

nodeTest(
  "the broker's compiled module graph loads eagerly before it can issue proof",
  async (t) => {
    const agent = isolateUpgrade(t);
    const root = release(t, installed, version);
    const output = join(agent, "loaded-files");
    const trace = preloadFlags(`
    import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    registerHooks({ load(url, context, next) {
      const result = next(url, context);
      if (url.startsWith('file:')) {
        appendFileSync(${JSON.stringify(output)}, fileURLToPath(url) + '\\n');
      }
      return result;
    } });`);
    await runNode(process.execPath, [...trace, join(root, entry), "--artifact-probe"]);
    const loaded = readFileSync(output, "utf8").trim().split("\n");
    assert.ok(loaded.includes(join(root, entry)));
    assert.ok(loaded.includes(join(root, dependency)));
    for (const file of new Set(loaded)) {
      const parsed = parseSync(file, readFileSync(file, "utf8"));
      assert.deepEqual(parsed.errors, [], file);
      const topLevelRequires = new Set<number>();
      for (const statement of parsed.program.body) {
        if (statement.type !== "VariableDeclaration") {
          continue;
        }
        for (const { init } of statement.declarations) {
          if (init?.type === "CallExpression" && init.callee.type === "Identifier") {
            const [argument] = init.arguments;
            if (argument?.type === "Literal" && typeof argument.value === "string") {
              topLevelRequires.add(init.callee.start);
            }
          }
        }
      }
      new Visitor({
        ImportExpression() {
          assert.fail(`Lazy import is outside the broker startup proof: ${file}`);
        },
        Identifier(node) {
          if (node.name === "require") {
            assert.ok(
              topLevelRequires.has(node.start),
              `Non-eager require in broker graph: ${file}`,
            );
          }
          assert.ok(
            !["createRequire", "eval", "Function", "Worker"].includes(node.name),
            `Indirect code loading in broker graph: ${file}`,
          );
        },
      }).visit(parsed.program);
    }
  },
);
