import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ForkOptions } from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { childEnvironment, RunnerStandby } from "../../src/agent/actor-spawn.ts";
import { actor } from "../../src/agent/process.ts";
import { launchAt, ownerDirectory } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { dead, until } from "../support/single-agent-runtime.ts";

nodeTest("a waiting delegate keeps the host alive until SDK readiness", () => {
  const spawnModule = new URL("../../src/agent/actor-spawn.ts", import.meta.url);
  const hostModule = new URL("../../src/agent/host.ts", import.meta.url);
  const probe = childProcess.execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {RunnerStandby,childEnvironment} from ${JSON.stringify(spawnModule.href)};
    import {packageRoot} from ${JSON.stringify(hostModule.href)};
    const pool=new RunnerStandby();
    pool.update(0,"call");
    const child=await pool.take("call",new AbortController().signal,process.cwd(),childEnvironment({sdk:packageRoot(),agentDir:process.env.HOME,owner:"probe"}));
    child.disconnect();
    console.log(child.pid);
  `,
    ],
    { encoding: "utf8" },
  );
  assert.match(probe.trim(), /^\d+$/u);
});

nodeTest(
  "streaming keeps one lookahead worker for a delegate burst; cancellation and shutdown retire only unassigned workers",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const agentDir = getPiAgentDir();
    const marker = path.join(cwd, "child-factories");
    const extensions = path.join(agentDir, "extensions");
    fs.mkdirSync(extensions, { recursive: true });
    const file = path.join(extensions, "standby.js");
    fs.writeFileSync(
      file,
      `
import fs from "node:fs";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, process.cwd(), process.env.PI_CODING_AGENT_DIR, process.env.PI_INTERCOM_PARENT_SESSION_ID]) + "\\n");
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("assigned")]);
  pi.registerProvider(model.provider);
}`,
    );
    t.after(() => fs.rmSync(file, { force: true }));
    const workers: ChildProcess[] = [];
    const ready = new Set<ChildProcess>();
    const fork = childProcess.fork;
    const observed = t.mock.method(
      childProcess,
      "fork",
      (entry: string | URL, args: readonly string[], options: ForkOptions) => {
        const child = fork(entry, args, options);
        if (args.includes("--standby")) {
          workers.push(child);
          child.once("message", (message: unknown) => {
            if (message === "ready") {
              ready.add(child);
            }
          });
        }
        return child;
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      observed.mock.restore();
      syncBuiltinESMExports();
    });
    const manager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const native = await createNativeSessionFixture({
      cwd,
      agentDir,
      sessionManager: manager,
      configure: agents,
    });
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    // Direct tool calls leave the owner idle. Record completions without starting
    // a new assistant turn that would retire any unclaimed standby worker.
    const sendMessage = native.pi.sendMessage.bind(native.pi);
    t.mock.method(
      native.pi,
      "sendMessage",
      (...[message, options]: Parameters<typeof sendMessage>) =>
        sendMessage(
          message,
          message.customType === "agent-completion" ? { ...options, triggerTurn: false } : options,
        ),
    );
    try {
      const delegate = native.session.agent.state.tools.find((entry) => entry.name === "delegate");
      assert.ok(delegate);
      const update = async (names: string[], index: number, id = String(index)) => {
        const partial = fauxAssistantMessage(
          names.map((name, i) => fauxToolCall(name, {}, { id: i === index ? id : String(i) })),
        );
        await native.session.extensionRunner.emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: { type: "toolcall_start", partial, contentIndex: index },
        });
      };
      await update(["read"], 0);
      assert.equal(workers.length, 0);
      await update(["delegate"], 0, "idle");
      const idle = workers[0];
      assert.ok(idle);
      await until(() => ready.has(idle), "unassigned SDK ready");
      assert.equal(fs.existsSync(marker), false);
      await native.session.extensionRunner.emit({
        type: "session_tree",
        newLeafId: null,
        oldLeafId: null,
      });
      await until(
        () => idle.exitCode !== null || idle.signalCode !== null,
        "branch change retired worker",
      );
      workers.shift();
      ready.clear();
      const names = ["delegate", "delegate", "delegate"];
      for (const index of [0, 0, 1, 2]) {
        await update(names, index);
      }
      assert.equal(workers.length, 1);
      const warm = workers[0];
      assert.ok(warm);
      await until(() => ready.has(warm), "one unclaimed SDK ready");
      assert.equal(fs.existsSync(marker), false);
      await native.session.extensionRunner.emitMessageEnd({
        type: "message_end",
        message: fauxAssistantMessage(
          names.map((name, i) => fauxToolCall(name, {}, { id: String(i) })),
          { stopReason: "toolUse" },
        ),
      });
      const receipts = await Promise.all(
        names.map((_, index) =>
          delegate.execute(String(index), { prompt: "Start", readOnly: true }),
        ),
      );
      const ids = receipts.map((receipt) => text(json(textAt(receipt.content))["id"]));
      const pids = ids.map((id) => actor(base, launchAt(base, id, owner))?.pid);
      assert.equal(new Set(pids).size, 3);
      assert.equal(pids[0], warm.pid);
      await until(
        () => ids.every((id) => fs.existsSync(path.join(base, id, "result.json"))),
        "all native completions",
      );
      for (const id of ids) {
        assert.equal(
          json(fs.readFileSync(path.join(base, id, "result.json"), "utf8"))["status"],
          "completed",
        );
      }
      assert.deepEqual(
        fs.readFileSync(marker, "utf8").trim().split("\n").toSorted(),
        pids.map((pid) => JSON.stringify([pid, fs.realpathSync(cwd), agentDir, owner])).toSorted(),
      );
      const cold = await delegate.execute("0", { prompt: "Cold", readOnly: true });
      const coldId = text(json(textAt(cold.content))["id"]);
      await until(() => fs.existsSync(path.join(base, coldId, "result.json")), "cold completion");
      assert.ok(!pids.includes(actor(base, launchAt(base, coldId, owner))?.pid));
      assert.equal(workers.length, 1);
      await update(["delegate"], 0, "replaced");
      await update(["bash"], 0, "other");
      await update(["delegate"], 0, "aborted");
      await native.session.extensionRunner.emitMessageEnd({
        type: "message_end",
        message: fauxAssistantMessage("", { stopReason: "aborted" }),
      });
      await update(["delegate"], 0, "unexecuted");
      await native.session.extensionRunner.emit({ type: "agent_end", messages: [] });
      assert.equal(workers.length, 4);
      await until(
        () =>
          workers.slice(1).every((child) => child.exitCode !== null || child.signalCode !== null),
        "unused workers exited before shutdown",
      );
      await update(["delegate"], 0, "shutdown");
      assert.equal(workers.length, 5);
      assert.equal(fs.readFileSync(marker, "utf8").trim().split("\n").length, 4);
    } finally {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    }
    await until(
      () => workers.every((child) => child.exitCode !== null || child.signalCode !== null),
      "assigned and idle workers exited",
    );
  },
);

function standbyStubs(t: TestContext, mode: "ready" | "wedged") {
  const realFork = childProcess.fork;
  const spawned: ChildProcess[] = [];
  const readiness = new Map<ChildProcess, Promise<void>>();
  const script =
    mode === "ready"
      ? 'process.once("disconnect", () => process.exit(0)); setTimeout(() => process.exit(0), 30_000); process.send?.("ready"); setInterval(() => {}, 1000)'
      : 'process.once("disconnect", () => process.exit(0)); setTimeout(() => process.exit(0), 30_000); setInterval(() => {}, 1000)';
  const fork = t.mock.method(
    childProcess,
    "fork",
    (entry: string | URL, args: readonly string[], options: ForkOptions) => {
      if (!args.includes("--standby")) {
        return realFork(entry, args, options);
      }
      const child = childProcess.spawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
      });
      spawned.push(child);
      if (mode === "ready") {
        readiness.set(
          child,
          new Promise<void>((resolve) => {
            child.once("message", (message: unknown) => {
              if (message === "ready") {
                resolve();
              }
            });
          }),
        );
      }
      return child;
    },
  );
  syncBuiltinESMExports();
  const waitReady = async (child: ChildProcess) => {
    await readiness.get(child);
  };
  const waitExited = async (child: ChildProcess) => {
    assert.ok(child.pid !== undefined);
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
    assert.ok(dead(child.pid));
  };
  t.after(() => {
    for (const child of spawned) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    fork.mock.restore();
    syncBuiltinESMExports();
  });
  return { spawned, waitReady, waitExited };
}

nodeTest("standby take times out and tears down a wedged warming runner", async (t) => {
  const { spawned } = standbyStubs(t, "wedged");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runners = new RunnerStandby();
  try {
    runners.update(0, "wedged", undefined);
    const wedged = spawned[0];
    assert.ok(wedged?.pid !== undefined);
    t.mock.timers.tick(5_000);
    const taking = runners.take(
      "wedged",
      new AbortController().signal,
      process.cwd(),
      childEnvironment({ sdk: packageRoot(), agentDir: getPiAgentDir(), owner: "wedged" }),
    );
    t.mock.timers.tick(5_000);
    assert.equal(runners.active, false);
    const result = await taking;
    assert.equal(result, undefined);
    t.mock.timers.reset();
    await until(
      () => wedged.exitCode !== null || wedged.signalCode !== null,
      "wedged standby process terminated",
    );
    assert.ok(dead(wedged.pid));
  } finally {
    t.mock.timers.reset();
    runners.close();
  }
});

nodeTest(
  "ready standby idles out after the shared five-minute policy without activity refresh",
  async (t) => {
    const realFork = childProcess.fork;
    const spawned: ChildProcess[] = [];
    const fork = t.mock.method(
      childProcess,
      "fork",
      (entry: string | URL, args: readonly string[], options: ForkOptions) => {
        const child = realFork(entry, args, options);
        if (args.includes("--standby")) {
          spawned.push(child);
        }
        return child;
      },
    );
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const runners = new RunnerStandby();
    try {
      runners.update(0, "warm-call", undefined);
      const warm = spawned[0];
      assert.ok(warm?.pid !== undefined);
      await new Promise<void>((resolve) => {
        warm.once("message", () => resolve());
      });
      assert.equal(runners.active, true);
      t.mock.timers.tick(10_000);
      assert.equal(dead(warm.pid), false);
      assert.equal(runners.active, true);
      t.mock.timers.tick(4 * 60_000);
      assert.equal(dead(warm.pid), false);
      assert.equal(runners.active, true);
      runners.update(1, "second-call", undefined);
      runners.update(1, undefined, undefined);
      runners.update(0, "warm-call", undefined);
      runners.discard("unrelated-tool");
      assert.equal(spawned.length, 1);
      assert.equal(runners.active, true);
      assert.equal(dead(warm.pid), false);
      t.mock.timers.tick(50_000);
      assert.equal(runners.active, false);
      if (warm.exitCode === null && warm.signalCode === null) {
        await new Promise<void>((resolve) => {
          warm.once("exit", () => resolve());
        });
      }
      assert.ok(dead(warm.pid));
      const forked = spawned.length;
      runners.update(0, "warm-call", undefined);
      runners.update(0, "", undefined);
      assert.equal(spawned.length, forked);
      assert.equal(runners.active, false);

      runners.update(1, "", undefined);
      const unnamed = spawned[forked];
      assert.ok(unnamed?.pid !== undefined);
      await new Promise<void>((resolve) => {
        unnamed.once("message", () => resolve());
      });
      t.mock.timers.tick(5 * 60_000);
      assert.equal(runners.active, false);
      if (unnamed.exitCode === null && unnamed.signalCode === null) {
        await new Promise<void>((resolve) => {
          unnamed.once("exit", () => resolve());
        });
      }
      assert.ok(dead(unnamed.pid));
      runners.update(1, "final-id", undefined);
      runners.update(1, "final-id", undefined);
      runners.update(1, "", undefined);
      assert.equal(spawned.length, forked + 1);
      assert.equal(runners.active, false);
    } finally {
      t.mock.timers.reset();
      runners.close();
      for (const child of spawned) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      fork.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest("timed-out warming calls remain suppressed per call index", async (t) => {
  const { spawned } = standbyStubs(t, "wedged");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runners = new RunnerStandby();
  const expire = async (index: number, id: string) => {
    const before = spawned.length;
    runners.update(index, id, undefined);
    const standby = spawned[before];
    assert.ok(standby?.pid !== undefined);
    t.mock.timers.tick(10_000);
    if (standby.exitCode === null && standby.signalCode === null) {
      await new Promise<void>((resolve) => {
        standby.once("exit", () => resolve());
      });
    }
    assert.ok(dead(standby.pid));
    assert.equal(runners.active, false);
  };
  try {
    await expire(0, "call-a");
    await expire(1, "call-b");
    const forked = spawned.length;
    runners.update(0, "call-a", undefined);
    assert.equal(spawned.length, forked);
    assert.equal(runners.active, false);
    runners.update(0, "", undefined);
    assert.equal(spawned.length, forked);
    runners.update(0, "next-call", undefined);
    assert.equal(spawned.length, forked + 1);
    assert.equal(runners.active, true);
  } finally {
    t.mock.timers.reset();
    runners.close();
  }
});

nodeTest("retain, close, abort, and claim deterministically retire a ready standby", async (t) => {
  const { spawned, waitReady, waitExited } = standbyStubs(t, "ready");
  const runners = new RunnerStandby();
  try {
    runners.update(0, "retained", undefined);
    const retained = spawned[0];
    assert.ok(retained?.pid !== undefined);
    await waitReady(retained);
    runners.retain(new Set(["other-call"]));
    assert.equal(runners.active, false);
    await waitExited(retained);

    runners.update(1, "closed", undefined);
    const closed = spawned[1];
    assert.ok(closed?.pid !== undefined);
    await waitReady(closed);
    runners.close();
    assert.equal(runners.active, false);
    await waitExited(closed);

    const controller = new AbortController();
    runners.update(2, "aborted", controller.signal);
    const aborted = spawned[2];
    assert.ok(aborted?.pid !== undefined);
    await waitReady(aborted);
    controller.abort();
    assert.equal(runners.active, false);
    await waitExited(aborted);

    runners.update(3, "claimed", undefined);
    const claimed = spawned[3];
    assert.ok(claimed?.pid !== undefined);
    await waitReady(claimed);
    const worker = await runners.take(
      "claimed",
      new AbortController().signal,
      process.cwd(),
      childEnvironment({ sdk: packageRoot(), agentDir: getPiAgentDir(), owner: "claim" }),
    );
    assert.equal(worker, claimed);
    assert.equal(runners.active, false);
    assert.equal(dead(claimed.pid), false);
  } finally {
    runners.close();
  }
});

nodeTest(
  "post-ready standby exit or disconnect suppresses late updates for its call",
  async (t) => {
    const { spawned, waitReady, waitExited } = standbyStubs(t, "ready");
    const runners = new RunnerStandby();
    try {
      runners.update(0, "warm-call", undefined);
      const exited = spawned[0];
      assert.ok(exited?.pid !== undefined);
      await waitReady(exited);
      exited.kill("SIGKILL");
      await waitExited(exited);
      assert.equal(runners.active, false);
      const afterExit = spawned.length;
      runners.update(0, "warm-call", undefined);
      runners.update(0, "", undefined);
      assert.equal(spawned.length, afterExit);
      assert.equal(runners.active, false);

      runners.update(1, "", undefined);
      const disconnected = spawned[afterExit];
      assert.ok(disconnected?.pid !== undefined);
      await waitReady(disconnected);
      disconnected.disconnect();
      await waitExited(disconnected);
      assert.equal(runners.active, false);
      const afterDisconnect = spawned.length;
      runners.update(1, "final-id", undefined);
      runners.update(1, "final-id", undefined);
      runners.update(1, "", undefined);
      assert.equal(spawned.length, afterDisconnect);
      assert.equal(runners.active, false);
    } finally {
      runners.close();
    }
  },
);
