import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import {
  cleanup,
  dead,
  nativeRoot,
  run,
  runNativePhase,
  until,
} from "../support/single-agent-runtime.ts";

for (const phase of [
  "early-guidance",
  "interrupted-notice",
  "inspect-siblings",
  "sdk-profiles",
  "malformed-sibling",
]) {
  nodeTest(`native delegation: ${phase}`, async () => {
    await runNativePhase(phase);
  });
}

for (const managed of [false, true]) {
  nodeTest(
    `worker death during session_start with ${managed ? "surviving launcher" : "no launcher"}`,
    async () => {
      const root = await nativeRoot("sa-start-");
      let failure: Error | undefined;
      try {
        run(root, managed ? "startup-death-managed" : "startup-death", true);
        const pid = Number(fs.readFileSync(path.join(root, "entered")));
        const directory = fs.readFileSync(path.join(root, "actor-directory"), "utf8");
        const requests = path.join(root, "requests.jsonl");
        if (managed) {
          fs.writeFileSync(path.join(root, "release-gate"), "");
          await until(
            () => fs.existsSync(path.join(directory, "result.json")),
            "actor runs after worker death",
          );
          assert.match(fs.readFileSync(requests, "utf8"), /"prompt":"STARTUP"/);
          fs.unlinkSync(path.join(path.dirname(directory), "attachment.json"));
        }
        await until(() => dead(pid), "actor exits on owner death");
        if (!managed) {
          assert.equal(fs.existsSync(requests), false);
          assert.equal(fs.existsSync(path.join(directory, "ready.json")), false);
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      } finally {
        if (managed) {
          for (const file of fs.readdirSync(root, { recursive: true })) {
            if (typeof file === "string" && file.endsWith("/attachment.json")) {
              fs.rmSync(path.join(root, file), { force: true });
            }
          }
        }
        try {
          await cleanup(root);
        } catch (cleanupError) {
          failure ??=
            cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError));
        }
      }
      if (failure !== undefined) {
        throw failure;
      }
    },
  );
}
