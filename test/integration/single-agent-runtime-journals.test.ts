import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";
import { arr, compile, int, nullable, num, obj, opt, str } from "@earendil-works/pi-schema";
import { publishAttachment } from "../../src/agent/attachment.ts";
import { ensureActor, ownIdentity } from "../../src/agent/process.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  repo,
  sdk,
  seed,
  nativeRoot,
  run,
  until,
  dead,
  cleanup,
} from "../support/single-agent-runtime.ts";

const crashEvidenceValidator = compile(
  obj(
    { entries: arr(obj({ type: str(), customType: opt(str()) }, { open: true })) },
    { open: true },
  ),
);
const claimValidator = compile(obj({ token: str() }, { open: true }));
const exitStatusValidator = compile(
  obj({ code: nullable(int()), signal: nullable(str()) }, { open: true }),
);
const endedAtValidator = compile(obj({ endedAt: num() }, { open: true }));

nodeTest(
  "single-agent native preparation SIGKILL leaves only an unadmitted directory and does not starve saved completion or subsequent launches",
  { timeout: 60000 },
  async () => {
    const root = await nativeRoot("sa-preparation-");
    try {
      run(root, "launch-preparation-crash", true);
      const saved = seed(root);
      await until(
        () =>
          fs.existsSync(
            path.join(
              root,
              "agent/sessions/agent-runs",
              saved.sessionId,
              saved.runId,
              "result.json",
            ),
          ) && dead(saved.childPid),
        "valid sibling publishes its interrupted result and exits after parent death",
      );
      run(root, "launch-preparation-reopen");
    } finally {
      await cleanup(root);
    }
  },
);
nodeTest(
  "single-agent native parking keeps parent-death shutdown while its native save is blocked",
  { timeout: 60000 },
  async () => {
    const root = await nativeRoot("sa-park-orphan-");
    try {
      run(root, "park-orphan", true);
      const saved = seed(root);
      await until(() => dead(saved.childPid), "parking actor exits after its parent dies");
      const dir = path.join(root, "agent/sessions/agent-runs", saved.sessionId, saved.runId);
      assert.equal(fs.existsSync(path.join(dir, "parked.json")), false);
      assert.ok(
        fs.readdirSync(dir).some((name) => name.endsWith(".jsonl")),
        "journal kept",
      );
    } finally {
      await cleanup(root);
    }
  },
);
nodeTest(
  "single-agent native cwd captures active parent B, initializes fork C once and restores child-selected D on cold continuation",
  { timeout: 60000 },
  async () => {
    const root = await nativeRoot("sa-cwd-");
    try {
      run(root, "cwd");
      await until(() => dead(seed(root).childPid), "old cwd actor actually exits");
      run(root, "cwd-reopen");
    } finally {
      await cleanup(root);
    }
  },
);
nodeTest(
  "single-agent actual native runtime shutdown joins admitted filesystem initialization",
  { timeout: 30000 },
  async () => {
    const root = await nativeRoot("sa-shutdown-");
    try {
      const result = spawnSync(
        process.execPath,
        [path.join(repo, "test/fixtures/single-agent-shutdown.mjs"), root, repo, sdk],
        { cwd: repo, encoding: "utf8", timeout: 25000 },
      );
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    } finally {
      await cleanup(root);
    }
  },
);
nodeTest(
  "single-agent native child usage is recorded exactly once per native entry and never charged to the parent across notice, concurrent inspection, cold and resident continuations and a fresh reader; a resident continuation reads only its appended journal records",
  { timeout: 60000 },
  async () => {
    const root = await nativeRoot("sa-usage-");
    try {
      run(root, "usage");
      run(root, "usage-reopen");
    } finally {
      await cleanup(root);
    }
  },
);
for (const crash of [undefined, "before", "after"]) {
  nodeTest(
    `single-agent cold stopped-result recovery ${crash === undefined ? "after orderly parent exit" : `after SIGKILL ${crash} native append`}`,
    { timeout: 90000 },
    async () => {
      const root = await nativeRoot("sa-cold-");
      try {
        run(root, "seed");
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
          "parent exit stops the child and retains its canonical result",
        );
        if (crash !== undefined) {
          run(root, `crash-${crash}`, true);
          const evidence: unknown = JSON.parse(
            fs.readFileSync(path.join(root, `crash-${crash}.json`), "utf8"),
          );
          assertValid(crashEvidenceValidator, evidence);
          assert.equal(
            evidence.entries.filter(
              (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
            ).length,
            crash === "after" ? 1 : 0,
          );
        }
        run(root, "resume");
        run(root, "reopen");
        if (crash === "after") {
          run(root, "foreign");
          run(root, "fork-owner");
        }
        if (crash === undefined) {
          run(root, "cold-continue");
        }
      } finally {
        await cleanup(root);
      }
    },
  );
}
nodeTest(
  "failed native actor spawns release only their launch claim and preserve the OS error",
  async (t) => {
    const root = await nativeRoot("sa-spawn-failure-");
    t.after(async () => {
      try {
        fs.chmodSync(path.join(root, "denied"), 0o700);
      } finally {
        await cleanup(root);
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
    async (t) => {
      const root = await nativeRoot("sa-startup-failure-");
      t.after(() => cleanup(root));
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
