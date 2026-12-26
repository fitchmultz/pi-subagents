import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { isChildProcessZombie } from "../../src/shared/post-exit-stdio-guard.ts";
import { numberValue, readJson, record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));
const isolatedHome = new URL("../support/isolated-home.ts", import.meta.url).href;

// Publish from the innermost process so cancellation cannot pass by stopping at startup.
const worker = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync("pending", JSON.stringify({
  home: process.env.HOME, runner: Number(process.argv[1]), test: process.ppid, worker: process.pid,
}));
fs.renameSync("pending", "ready");
setTimeout(() => process.exit(1), 30000);
`;

async function checkStop(mode: string, reason: "SIGINT" | "SIGTERM" | "timeout") {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "ps-stop-"));
  const file = join(fixture.path, "hold.mjs");
  const ready = join(fixture.path, "ready");
  writeFileSync(
    file,
    `import ${JSON.stringify(isolatedHome)};
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(worker)}, String(process.ppid)], { stdio: "ignore" });`,
  );
  const child = spawn(process.execPath, [runner, mode, "--timeout-ms", "5000", file], {
    cwd: fixture.path,
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      HOME: fixture.path,
      TMPDIR: fixture.path,
      PI_INTERCOM_RUNTIME_DIR: join(fixture.path, "ic"),
    },
  });
  const exit = once(child, "exit");
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  try {
    await waitFor(() => existsSync(ready) || child.exitCode !== null, "suite worker publication");
    assert.ok(existsSync(ready), errors);
    const published = record(readJson(ready));
    const root = dirname(text(published.home));
    assert.ok(existsSync(root));
    if (reason !== "timeout") {
      child.kill(reason);
    }
    await exit;
    for (const value of [published.runner, published.test, published.worker]) {
      const pid = numberValue(value);
      if (!isChildProcessZombie(pid)) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
    }
    assert.equal(existsSync(root), false, "suite home must be gone at wrapper exit");
    await closed;
    if (reason === "timeout") {
      assert.equal(child.exitCode, 1);
      assert.match(errors, /tests timed out after 5000ms/);
    } else {
      assert.equal(child.signalCode, reason);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exit;
    }
  }
}

nodeTest("the suite watchdog rejects delays Node would clamp to one millisecond", () => {
  const result = spawnSync(
    process.execPath,
    [runner, "unit", "--timeout-ms", "2147483648", "unused.mjs"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--timeout-ms must be between 1 and 2147483647/);
});

nodeTest(
  "suite cancellation retires the runner group and its home",
  { concurrency: 2 },
  async (t) => {
    await Promise.all(
      ["unit", "integration"].flatMap((mode) =>
        (["SIGINT", "SIGTERM", "timeout"] as const).map((reason) =>
          t.test(`${mode} ${reason}`, () => checkStop(mode, reason)),
        ),
      ),
    );
  },
);
