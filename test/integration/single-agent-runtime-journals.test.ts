import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";
import { compile, int, nullable, num, obj, str } from "@earendil-works/pi-schema";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { ensureActor, ownIdentity } from "../../src/agent/process.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { dead, nativeFixture, repo, sdk, seed, until } from "../support/single-agent-runtime.ts";

const shellFamilyValidator = compile(obj({ pid: int(), descendant: int() }, { open: true }));
const claimValidator = compile(obj({ token: str() }, { open: true }));
const exitStatusValidator = compile(
  obj({ code: nullable(int()), signal: nullable(str()) }, { open: true }),
);
const endedAtValidator = compile(obj({ endedAt: num() }, { open: true }));

nodeTest(
  "single-agent native preparation SIGKILL leaves only an unadmitted directory and does not starve saved completion or subsequent launches",
  { timeout: 60000 },
  async () => {
    await using fixture = await nativeFixture();
    const { root, run } = fixture;
    run("launch-preparation-crash", true);
    const saved = seed(root);
    const result = path.join(
      root,
      "agent/sessions/agent-runs",
      saved.sessionId,
      saved.runId,
      "result.json",
    );
    await until(
      () => fs.existsSync(result) && dead(saved.childPid),
      "valid sibling publishes its interrupted result and exits after parent death",
    );
    run("launch-preparation-reopen");
  },
);
nodeTest(
  "single-agent native cwd captures active parent B, initializes fork C once and restores child-selected D on cold continuation",
  { timeout: 60000 },
  async () => {
    await using fixture = await nativeFixture();
    fixture.run("cwd");
    const { childPid } = seed(fixture.root);
    await until(() => dead(childPid), "old cwd actor actually exits");
    fixture.run("cwd-reopen");
  },
);
nodeTest(
  "single-agent actual native runtime shutdown joins admitted filesystem initialization",
  { timeout: 30000 },
  async () => {
    await using fixture = await nativeFixture();
    const result = spawnSync(
      process.execPath,
      [path.join(repo, "test/fixtures/single-agent-shutdown.mjs"), fixture.root, repo, sdk],
      { cwd: repo, encoding: "utf8", timeout: 25000 },
    );
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  },
);
nodeTest(
  "single-agent native child usage is recorded exactly once per native entry and never charged to the parent across notice, concurrent inspection, cold and resident continuations and a fresh reader; a resident continuation reads only its appended journal records",
  { timeout: 60000 },
  async () => {
    await using fixture = await nativeFixture();
    fixture.run("usage");
    fixture.run("usage-reopen");
  },
);
for (const [death, phase] of [
  ["SIGKILL", "bash-seed"],
  ["SIGKILL with reused attachment PID", "bash-parent-reuse"],
] as const) {
  nodeTest(
    `single-agent parent ${death} stops native shell work and cold continuation reuses the interrupted child conversation`,
    { timeout: 60000 },
    async () => {
      await using fixture = await nativeFixture();
      const { root, run } = fixture;
      try {
        if (phase === "bash-parent-reuse") {
          const child = spawn(
            process.execPath,
            [path.join(repo, "test/fixtures/single-agent-parent.mjs"), root, repo, sdk, phase],
            { cwd: repo, detached: true, stdio: "inherit", timeout: 35000 },
          );
          const exitSignal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (_code, signal) => resolve(signal));
          });
          assert.equal(exitSignal, "SIGKILL");
        } else {
          run(phase, true);
        }
        const saved = seed(root);
        const family: unknown = JSON.parse(
          fs.readFileSync(path.join(root, "shell-family.json"), "utf8"),
        );
        assertValid(shellFamilyValidator, family);
        await until(
          () => [saved.childPid, family.pid, family.descendant].every(dead),
          "actor and native shell descendants terminate without any request to the dead parent",
        );
        if (saved.bystanderPid !== undefined) {
          const beat = path.join(root, "parent-bystander-heartbeat");
          const size = fs.statSync(beat).size;
          await until(
            () => fs.statSync(beat).size > size,
            "the reused parent PID survives the actor's actual shutdown",
          );
          process.kill(saved.bystanderPid, 0);
        }
        run("resume-stopped-bash");
      } finally {
        if (fs.existsSync(path.join(root, "seed.json"))) {
          const pid = seed(root).bystanderPid;
          if (pid !== undefined && !dead(pid)) {
            process.kill(pid, "SIGKILL");
          }
        }
      }
    },
  );
}

nodeTest(
  "failed native actor spawns release only their launch claim and preserve the OS error",
  async (t) => {
    // A spawn rejected by the OS cannot register a broker peer.
    const temp = fs.mkdtempDisposableSync(path.join(tmpdir(), "sa-spawn-"));
    const root = temp.path;
    t.after(() => {
      try {
        fs.chmodSync(path.join(root, "denied"), 0o700);
      } finally {
        temp.remove();
      }
    });
    const base = path.join(root, "owner");
    const directory = path.join(base, "run");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(root, "file");
    fs.writeFileSync(file, "");
    const denied = path.join(root, "denied");
    fs.mkdirSync(denied, { mode: 0o000 });
    const cases = [
      [path.join(root, "missing"), "ENOENT"],
      [path.join(file, "child"), "ENOTDIR"],
      [denied, "EACCES"],
    ] as const;
    for (const [cwd, code] of cases) {
      const probe = spawnSync(process.execPath, ["-e", ""], { cwd });
      if (code === "EACCES" && probe.error === undefined) {
        t.diagnostic("EACCES case unavailable: current user can enter mode-000 directory");
        continue;
      }
      assert.ok(probe.error && "code" in probe.error);
      assert.equal(probe.error.code, code);
      const launch = { ...usageLaunch(path.join(directory, "child.jsonl")), cwd };
      const matchesBoundary = (error: unknown): boolean => {
        if (!(error instanceof Error) || !("code" in error) || error.code !== code) {
          return false;
        }
        if (code === "ENOENT" || code === "ENOTDIR") {
          return error.message.includes(cwd) && !error.message.includes(process.execPath);
        }
        return true;
      };
      await Promise.all([
        assert.rejects(ensureActor(base, launch), matchesBoundary),
        assert.rejects(ensureActor(base, launch), matchesBoundary),
      ]);
      await assert.rejects(ensureActor(base, launch), matchesBoundary);
      assert.equal(fs.existsSync(path.join(directory, "actor.lock")), false);
    }
    fs.mkdirSync(path.join(directory, "actor.lock"));
    await assert.rejects(
      ensureActor(base, usageLaunch(path.join(directory, "child.jsonl"))),
      /ambiguous/,
    );
    assert.equal(fs.existsSync(path.join(directory, "actor.lock")), true);
  },
);

for (const [name, thrown, error] of [
  ["Error", "new Error('CONTROLLED_SDK_STARTUP_FAILURE')", "CONTROLLED_SDK_STARTUP_FAILURE"],
  ["circular", "Object.assign(failure, { self: failure })", "Unserializable failure"],
] as const) {
  nodeTest(
    `single-agent detached actor publishes a canonical failed result when a controlled SDK double throws ${name} at startup`,
    { timeout: 30000 },
    async () => {
      await using fixture = await nativeFixture();
      const { root } = fixture;
      const sdkDouble = path.join(root, "sdk");
      fs.mkdirSync(path.join(sdkDouble, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(sdkDouble, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
      );
      fs.writeFileSync(
        path.join(sdkDouble, "dist/index.js"),
        `const failure = {};
export const SessionManager = { open: () => ({}) };
export async function createAgentSessionRuntime() { throw ${thrown}; }
`,
      );
      const base = path.join(root, "owner");
      const directory = path.join(base, "run");
      fs.mkdirSync(directory, { recursive: true });
      publishAttachment(base, ownIdentity(), "parent", true);
      const launch = {
        ...usageLaunch(path.join(directory, "child.jsonl")),
        owner: "owner",
        sdk: sdkDouble,
      };
      fs.writeFileSync(path.join(directory, "launch.json"), JSON.stringify(launch));
      await ensureActor(base, launch);
      const claim: unknown = JSON.parse(
        fs.readFileSync(path.join(directory, "actor.lock/claim.json"), "utf8"),
      );
      assertValid(claimValidator, claim);
      const exitFile = path.join(directory, `exit-${claim.token}.json`);
      await until(() => fs.existsSync(exitFile), "detached actor exit is recorded");
      const exit: unknown = JSON.parse(fs.readFileSync(exitFile, "utf8"));
      assertValid(exitStatusValidator, exit);
      assert.deepEqual(
        {
          code: exit.code,
          signal: exit.signal,
          log: fs.readFileSync(path.join(directory, "runner.log"), "utf8"),
        },
        { code: 1, signal: null, log: "" },
      );
      assert.equal(fs.readFileSync(path.join(directory, "output.txt"), "utf8"), "");
      const result: unknown = JSON.parse(
        fs.readFileSync(path.join(directory, "result.json"), "utf8"),
      );
      assertValid(endedAtValidator, result);
      assert.deepEqual(result, {
        id: "run",
        owner: "owner",
        status: "failed",
        endedAt: result.endedAt,
        error,
      });
    },
  );
}
