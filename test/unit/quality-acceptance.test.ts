import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test as nodeTest } from "node:test";

nodeTest(
  "acceptance partitions the full gate and propagates the first failure",
  {
    skip: process.platform === "win32",
  },
  () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-accept-"));
    const trace = join(fixture.path, "visited");
    writeFileSync(
      join(fixture.path, "npm"),
      `#!/usr/bin/env node
const [command, ...args] = process.argv.slice(2);
if (command !== "run") process.exit(2);
process.getBuiltinModule("node:fs").appendFileSync("visited", args.join(" ") + "\\n");
if (args[0] === process.env.FAIL_GATE) process.exitCode = 7;
`,
      { mode: 0o700 },
    );
    const invoke = (args: string[], failure?: string) => {
      writeFileSync(trace, "");
      const run = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "../../quality/acceptance.ts"), ...args],
        {
          cwd: fixture.path,
          env: {
            ...process.env,
            HOME: fixture.path,
            TMPDIR: fixture.path,
            PI_INTERCOM_RUNTIME_DIR: join(fixture.path, "ic"),
            PATH: [fixture.path, process.env["PATH"]].join(delimiter),
            FAIL_GATE: failure,
          },
          encoding: "utf8",
        },
      );
      assert.ifError(run.error);
      assert.equal(run.status, failure === undefined ? 0 : 7, run.stdout + run.stderr);
      if (failure !== undefined) {
        assert.ok(run.stdout.includes(`[acceptance] ${failure}: FAIL (7)`), run.stdout);
      }
      return readFileSync(trace, "utf8").trim().split("\n");
    };

    const full = invoke([]);
    assert.deepEqual(full, [
      "build",
      "lint",
      "check:shell",
      "format:check",
      "typecheck",
      "typecheck:declarations",
      "check:size",
      "check:waivers",
      "check:workflow-pins",
      "check:quality",
      "smoke:package",
      "smoke:install",
      "test:unit",
      "test:integration",
    ]);
    const runtime = invoke(["runtime"]);
    assert.deepEqual([...invoke(["static"]), ...runtime], full);

    const smoke = invoke(["runtime", "--phase", "smoke"]);
    assert.deepEqual(smoke, ["smoke:package", "smoke:install"]);
    const shard = ["runtime", "--phase", "tests", "--shard", "2/3"];
    const tests = invoke(shard);
    assert.deepEqual(tests, ["test:unit -- --shard 2/3", "test:integration -- --shard 2/3"]);
    assert.deepEqual(
      [...smoke, ...tests.map((command) => command.replace(" -- --shard 2/3", ""))],
      runtime,
    );
    assert.deepEqual(invoke(shard, "test:unit"), ["test:unit -- --shard 2/3"]);

    assert.deepEqual(invoke(["runtime", "--phase", "base"]), [...smoke, "test:unit"]);
    assert.deepEqual(invoke(["runtime", "--phase", "integration", "--shard", "2/3"]), [
      "test:integration -- --shard 2/3",
    ]);
  },
);
