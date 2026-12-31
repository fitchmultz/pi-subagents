import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { hasErrorCode, errorMessage } from "../../src/shared/unknown.ts";
import {
  assertDefined,
  json,
  numberValue,
  readJson,
  record,
  records,
} from "../support/assertions.ts";
import { bridgeRequest, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { repo } from "../support/intercom-bridge-integration.ts";
import { waitFor } from "../support/native-readiness.ts";

nodeTest(
  "an audit file starts a new generation before passing 8 MiB and keeps the previous one",
  { timeout: 30000 },
  async () => {
    const root = mkdtempSync("/tmp/pib-audit-");
    const env = {
      ...process.env,
      HOME: root,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      PI_CODING_AGENT_DIR: join(root, "agent"),
    };
    let bridge: ReturnType<typeof start> | undefined;
    try {
      const credential = parseCredential(
        json(
          (
            await exec(
              process.execPath,
              [
                join(repo, "scripts/intercom-bridge-credentials.mjs"),
                "init",
                join(root, "keys"),
                "--cwd",
                root,
                "--port",
                "0",
              ],
              { env },
            )
          ).stdout,
        ),
      );
      const audit = join(root, "audit.jsonl");
      const previous = `${audit}.1`;
      const generation = 8 * 1024 * 1024;
      writeFileSync(audit, "", { mode: 0o600 });
      truncateSync(audit, generation);
      bridge = start(
        "src/pi-intercom/bridge.ts",
        ["--config", join(root, "keys/config.json"), "--audit", audit],
        env,
      );
      const current = () => {
        if (!existsSync(previous)) {
          return [];
        }
        try {
          return readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map(json);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return [];
          }
          throw error;
        }
      };
      await waitFor(
        () => current().some((row) => row["event"] === "listening"),
        "the listening event in a new audit generation",
        15000,
      );
      assert.equal(statSync(previous).size, generation, "the full generation is kept whole");
      assert.equal(statSync(audit).mode & 0o777, 0o600);
      const ready = current().find((row) => row["event"] === "listening");
      assertDefined(ready);
      const api = bridgeRequest(`https://127.0.0.1:${numberValue(ready["port"])}`, credential);
      const { requestId } = (await api("list")).body;
      await waitFor(
        () => current().some((row) => row["event"] === "request" && row["requestId"] === requestId),
        "the next request in the same generation",
        15000,
      );
      assert.equal(statSync(previous).size, generation, "the new generation keeps appending");
      assert.ok(!bridge.output().includes('"event":'), "audit events never reach stdout");
    } finally {
      if (bridge) {
        await stop(bridge.child);
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "credential issue cannot overwrite a concurrent revocation",
  { timeout: 30000 },
  async () => {
    const root = mkdtempSync("/tmp/pib-lock-");
    const dir = join(root, "credentials");
    const tool = join(repo, "scripts/intercom-bridge-credentials.mjs");
    let signingPid: number | undefined;
    let issuing: Promise<unknown> | undefined;
    let cleanupError: Error | undefined;
    try {
      const original = parseCredential(
        json((await exec(process.execPath, [tool, "init", dir, "--cwd", root])).stdout),
      );
      const ready = join(root, "signing-ready");
      const wrapper = join(root, "pause-openssl");
      writeFileSync(
        wrapper,
        `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFileSync, renameSync } from "node:fs";
if (process.argv[2] === "ecparam") {
  const timer = setTimeout(() => process.exit(1), 20000);
  process.once("SIGUSR1", () => {
    clearTimeout(timer);
    execFileSync("openssl", process.argv.slice(2));
    process.exit(0);
  });
  writeFileSync(${JSON.stringify(`${ready}.tmp`)}, String(process.pid));
  renameSync(${JSON.stringify(`${ready}.tmp`)}, ${JSON.stringify(ready)});
} else {
  execFileSync("openssl", process.argv.slice(2));
}
`,
        { mode: 0o700 },
      );
      const signing = new Promise<void>((resolveReady, reject) => {
        const watcher = watch(root, (_event, name) => {
          if (name?.toString() !== "signing-ready") {
            return;
          }
          signingPid = Number(readFileSync(ready, "utf8"));
          clearTimeout(timer);
          watcher.close();
          resolveReady();
        });
        const timer = setTimeout(() => {
          watcher.close();
          reject(new Error("Signer never reached key creation."));
        }, 10000);
      });
      issuing = exec(process.execPath, [tool, "issue", dir, "maintenance"], {
        env: { ...process.env, OPENSSL: wrapper },
      });
      issuing.catch(() => {
        /* The same original promise is awaited after signer release and in teardown. */
      });
      await signing; // Actual issue owns its read/modify/write window before testing the conflicting command.
      await assert.rejects(
        exec(process.execPath, [tool, "revoke", dir, "grok-bot"]),
        /Another credential command holds/,
      );
      assertDefined(signingPid);
      process.kill(signingPid, "SIGUSR1");
      await issuing;
      const configPath = join(dir, "config.json");
      const clients = records(record(readJson(configPath))["clients"]);
      assert.equal(
        clients.find((client) => client["name"] === "grok-bot")?.["fingerprint256"],
        original.fingerprint256,
      );
      const rotationConfig = record(readJson(configPath));
      const identity = records(rotationConfig["clients"]).find(
        (client) => client["name"] === "grok-bot",
      );
      assertDefined(identity);
      identity["wake"] = { envFile: join(root, "private-wake.env") };
      writeFileSync(configPath, JSON.stringify(rotationConfig), { mode: 0o600 });
      const rotated = parseCredential(
        json((await exec(process.execPath, [tool, "issue", dir, "grok-bot"])).stdout),
      );
      assert.notEqual(rotated.fingerprint256, original.fingerprint256);
      assert.deepEqual(
        records(record(readJson(configPath))["clients"]).find(
          (client) => client["name"] === "grok-bot",
        )?.["wake"],
        identity["wake"],
        "certificate rotation preserves the local wake policy",
      );
      await exec(process.execPath, [tool, "revoke", dir, "grok-bot"]);
      assert.ok(
        !records(record(readJson(configPath))["clients"]).some(
          (client) => client["name"] === "grok-bot",
        ),
      );
    } finally {
      if (signingPid !== undefined) {
        try {
          process.kill(signingPid, "SIGKILL");
        } catch (error) {
          if (!hasErrorCode(error, "ESRCH")) {
            cleanupError = error instanceof Error ? error : new Error(errorMessage(error));
          }
        }
      }
      if (issuing) {
        await issuing.catch(() => {
          /* Expected if teardown killed the paused signer. */
        });
      }
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        cleanupError ??= error instanceof Error ? error : new Error(errorMessage(error));
      }
    }
    // A primary failure propagates through finally; report cleanup failure only after primary success.
    if (cleanupError) {
      throw cleanupError;
    }
  },
);
