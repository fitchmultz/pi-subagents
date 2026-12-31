import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { subagentBackgroundWork } from "../../src/agent/background-work.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";

nodeTest(
  "background work batches unresolved claims without resolving saved runtimes",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-background-work-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const sdk = path.join(base, "retired-sdk");
    const draft = usageLaunch(path.join(base, "child.jsonl"));
    const sessionManager = SessionManager.inMemory(base);
    const add = (id: string, state: "live" | "admitted" | "dead" | "superseded" | "settled") => {
      const dir = path.join(base, id);
      const launch = { ...draft, id, rootId: id, sdk, name: id };
      write(path.join(dir, "launch.json"), launch);
      if (state === "settled") {
        write(path.join(dir, "result.json"), {
          owner: launch.owner,
          id,
          status: "completed",
          endedAt: 1,
        });
        return launch;
      }
      const pid = process.pid;
      write(path.join(dir, "actor.lock", "process.json"), {
        pid,
        token: id,
        identity: "unverified",
      });
      if (state === "admitted" || state === "dead") {
        write(path.join(dir, `exit-${id}.json`), { pid, code: 1, signal: null, at: 1 });
      }
      if (state === "admitted") {
        write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: 1 });
      } else if (state === "superseded") {
        write(path.join(dir, "successor.json"), { id: "newer" });
      }
      return launch;
    };
    const first = add("a-live", "live");
    add("b-admitted", "admitted");
    add("c-live", "live");
    add("d-dead", "dead");
    add("e-superseded", "superseded");
    add("f-settled", "settled");
    add("g-damaged", "live");
    fs.writeFileSync(path.join(base, "g-damaged", "exit-g-damaged.json"), "{broken");
    const readFile = t.mock.method(fs, "readFileSync");
    const exec = t.mock.method(childProcess, "execFile");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    let stopped: unknown;
    const work = await subagentBackgroundWork({
      base,
      owner: draft.owner,
      sessionManager,
      survivesRestart: true,
      stop: (launch) => {
        stopped = launch;
      },
    });
    assert.deepEqual(
      work.map(({ id }) => id),
      ["a-live", "b-admitted", "c-live", "f-settled"],
    );
    const [item] = work;
    assert.ok(item);
    assert.equal(item.description, "Subagent a-live (a-live)");
    assert.equal(item.survivesRestart, true);
    if (process.platform === "darwin") {
      assert.equal(exec.mock.calls.filter(({ arguments: [file] }) => file === "/bin/ps").length, 1);
    }
    assert.ok(
      !readFile.mock.calls.some(({ arguments: [file] }) => file === path.join(sdk, "package.json")),
    );
    await item.cancel();
    assert.deepEqual(stopped, first);
  },
);
