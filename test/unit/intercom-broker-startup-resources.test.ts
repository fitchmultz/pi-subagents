import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { it as nodeIt } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

for (const failure of ["error", "exit"]) {
  nodeIt(`broker ${failure} leaves no startup retry timer`, () => {
    const probe = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import { ensureBrokerReady } from "./src/pi-intercom/broker/spawn.ts";
      await assert.rejects(
        ${failure === "error" ? 'ensureBrokerReady("./missing-broker", [])' : 'ensureBrokerReady(process.execPath, ["-e", "process.exit(12)"])'},
        ${failure === "error" ? "/Failed to spawn/" : "/exited before startup with code 12/"}
      );
      console.log(process.getActiveResourcesInfo().filter(name => name === "Timeout").length);
      process.exit(0);
    `,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(probe.trim(), "0");
  });
}
