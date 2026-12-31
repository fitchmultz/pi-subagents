import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net, { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import {
  agyConversationIndexPath,
  agyStateDir,
  agyWakeDir,
  agyWakeFilePath,
  pruneStaleAgyFiles,
  readConversationIndex,
  writeConversationIndex,
} from "../../src/pi-intercom/agy/paths.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { scanRangeFromTail } from "../../src/pi-intercom/harness/delivery.ts";
import {
  parseJsonRecord,
  readLineFromSocket,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { DatabaseSync } from "node:sqlite";
import { MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { InboundJournal } from "../../src/pi-intercom/inbound-journal.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { resolveSessionGitContext } from "../../src/pi-intercom/session-targets.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  assert.ok(child.pid !== undefined);
  return child.pid;
}

nodeDescribe("performance and resource-utilization fixes", () => {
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

  for (const harness of ["agy", "claude"]) {
    nodeIt(`${harness} concurrent binds publish only one listener`, async (t) => {
      const hubs = Array.from({ length: 2 }, () =>
        harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub(),
      );
      t.after(async () => {
        await Promise.all(hubs.map((hub) => hub.close()));
      });
      const results = await Promise.all(hubs.map((hub) => hub.start()));
      assert.equal(results.filter((socketPath) => socketPath !== null).length, 1);
    });

    nodeIt(`${harness} shutdown joins an in-flight socket bind`, async (t) => {
      const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
      const create = t.mock.method(net, "createServer");
      const started = hub.start();
      const listener = create.mock.calls[0]?.result;
      assert.equal(listener?.listening, true);
      await hub.close();
      assert.equal(listener.listening, false);
      assert.equal(await started, null);
    });

    nodeIt(`${harness} closes the listener without unlinking its successor`, async (t) => {
      const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
      const create = t.mock.method(net, "createServer");
      t.after(() => hub.close());
      const socketPath = await hub.start();
      assert.ok(socketPath !== null);
      const listener = create.mock.calls[0]?.result;
      assert.equal(listener?.listening, true);
      fs.unlinkSync(socketPath);
      await using successor = net.createServer((socket) => {
        socket.once("data", () => socket.end("successor\n"));
      });
      successor.listen(socketPath);
      await once(successor, "listening");
      await hub.close();
      assert.equal(listener.listening, false);
      assert.equal((await readLineFromSocket(socketPath, "ping", 2000)).line, "successor");
    });

    nodeIt(`${harness} shutdown stops admission and joins active and retired peers`, async (t) => {
      const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
      const retired = Promise.withResolvers<undefined>();
      const current = Promise.withResolvers<undefined>();
      const start = t.mock.method(ExternalPeer.prototype, "start", () => undefined);
      const close = t.mock.method(ExternalPeer.prototype, "close", () => retired.promise);
      const socketPath = await hub.start();
      assert.ok(socketPath !== null);
      const idle = createConnection(socketPath);
      t.after(async () => {
        idle.destroy();
        retired.resolve(undefined);
        current.resolve(undefined);
        await hub.close();
      });
      await once(idle, "connect");
      idle.write('{"type":"hook"');
      const hook = async (id: string, event: string) => {
        const payload =
          harness === "agy"
            ? { conversationId: id, hookEventName: event, fullyIdle: event === "Stop" }
            : { session_id: id, hook_event_name: event };
        const response = await readLineFromSocket(
          socketPath,
          JSON.stringify({ type: "hook", harness, payload }),
          2000,
        );
        assert.equal(response.line, "{}");
      };
      await hook("retired-peer", harness === "agy" ? "Stop" : "SessionEnd");
      await hook("active-peer", "UserPromptSubmit");
      assert.equal(close.mock.callCount(), 1);
      close.mock.mockImplementation(() => current.promise);
      const lateSocket = hub instanceof AgyBridgeHub ? undefined : createConnection(socketPath);
      t.after(() => lateSocket?.destroy());
      let lateReply: Promise<string | undefined> | undefined;
      if (lateSocket !== undefined) {
        await once(lateSocket, "connect");
        lateSocket.setEncoding("utf8");
        lateReply = new Promise<string | undefined>((resolve) => {
          let buffer = "";
          lateSocket.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline !== -1) {
              resolve(buffer.slice(0, newline));
            }
          });
          lateSocket.once("close", () => resolve(undefined));
          lateSocket.once("error", () => resolve(undefined));
        });
      }
      const closing = hub.close();
      assert.equal(hub.close(), closing);
      assert.equal(fs.existsSync(socketPath), false);
      if (hub instanceof AgyBridgeHub) {
        const result = await hub.executeTool(
          { action: "status" },
          { conversationId: "late-peer" },
          undefined,
        );
        assert.equal(result.isError, true);
      } else {
        assert.ok(lateSocket !== undefined);
        assert.ok(lateReply !== undefined);
        lateSocket.write(
          `${JSON.stringify({
            type: "tool",
            harness: "claude",
            tool: "intercom",
            args: { action: "status" },
            context: { sessionId: "late-peer" },
          })}\n`,
        );
        const replyText = await lateReply;
        if (replyText !== undefined) {
          const reply = parseJsonRecord(replyText);
          assert.ok(reply !== undefined);
          assert.equal(reply["isError"], true);
        }
      }
      assert.equal(start.mock.callCount(), 2);
      assert.equal(close.mock.callCount(), 2);
      const settled = t.mock.fn();
      const done = closing.then(settled);
      current.resolve(undefined);
      if (!idle.destroyed) {
        await once(idle, "close", { signal: AbortSignal.timeout(2000) });
      }
      await nextTurn();
      assert.equal(settled.mock.callCount(), 0);
      retired.resolve(undefined);
      await done;
      assert.equal(hub.close(), closing);
    });
  }

  nodeIt("wake retires only the decoded non-actionable prefix, even before corrupt mail", (t) => {
    const stateDir = makeTempDir(t, "ps-wake-prefix-");
    fs.chmodSync(stateDir, 0o700);
    const lease = new MailboxPool(stateDir).acquire("AA".repeat(32), true);
    t.after(() => {
      lease.release();
    });
    const { mailbox } = lease;
    const from = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
    for (let i = 0; i < 38; i++) {
      const message = {
        id: `msg-${i}`,
        from: from.id,
        to: "remote-peer",
        timestamp: Date.now(),
        content: { text: i === 34 ? "act" : "note" },
      };
      assert.equal(mailbox.add({ from, message }), "stored");
    }
    const file = fs.readdirSync(stateDir).find((name) => name.endsWith(".sqlite"));
    assert.ok(file !== undefined);
    using db = new DatabaseSync(path.join(stateDir, file));
    db.exec("UPDATE mailbox SET envelope='not JSON' WHERE id='msg-36'");
    assert.equal(
      mailbox.nextNotification((row) => row.message.content.text === "act")?.message.id,
      "msg-34",
    );
    assert.throws(() => mailbox.nextNotification(() => false), /storage operation failed/);
    assert.deepEqual(
      db
        .prepare("SELECT id FROM mailbox WHERE notified=0 ORDER BY sequence")
        .all()
        .map((row) => row["id"]),
      ["msg-36", "msg-37"],
    );
    assert.equal(mailbox.page(0, 36).messages.length, 36, "retiring wake intent does not ACK mail");
  });

  nodeIt("wake retirement preserves progress and recovers from transient failures", (t) => {
    const stateDir = makeTempDir(t, "ps-wake-write-");
    fs.chmodSync(stateDir, 0o700);
    const lease = new MailboxPool(stateDir).acquire("AA".repeat(32), true);
    t.after(() => lease.release());
    const { mailbox } = lease;
    const from = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
    for (const id of ["first", "blocked", "last"]) {
      const message = { id, timestamp: Date.now(), content: { text: "note" } };
      assert.equal(mailbox.add({ from, message }), "stored");
    }
    const file = fs.readdirSync(stateDir).find((name) => name.endsWith(".sqlite"));
    assert.ok(file !== undefined);
    using db = new DatabaseSync(path.join(stateDir, file));
    db.exec(`CREATE TRIGGER fail_retirement BEFORE UPDATE OF notified ON mailbox
      WHEN OLD.id='blocked' BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
    assert.throws(() => mailbox.nextNotification(() => false), /storage operation failed/);
    assert.deepEqual(
      mailbox.pendingNotifications().messages.map((row) => row.message.id),
      ["blocked", "last"],
    );
    db.exec("DROP TRIGGER fail_retirement");
    t.mock.method(mailbox, "retireNotification").mock.mockImplementationOnce(() => {
      throw new Error("transient write failure");
    });
    assert.equal(mailbox.nextNotification((row) => row.message.id === "last")?.message.id, "last");
    assert.deepEqual(
      mailbox.pendingNotifications().messages.map((row) => row.message.id),
      ["last"],
    );
    assert.equal(mailbox.page(0, 3).messages.length, 3);
  });

  nodeIt("MailboxPool shares one SQLite Mailbox per fingerprint and ref-counts close", (t) => {
    const stateDir = makeTempDir(t, "ps-mailbox-pool-");
    fs.chmodSync(stateDir, 0o700);
    const pool = new MailboxPool(stateDir);
    const fp = "AA".repeat(32);

    const first = pool.acquire(fp, true);
    const second = pool.acquire(fp, true);
    assert.equal(first.mailbox, second.mailbox, "same fingerprint shares one Mailbox instance");

    const from: SessionInfo = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
    const message = {
      id: "msg-shared-1",
      from: from.id,
      to: "remote-peer",
      timestamp: Date.now(),
      content: { text: "hello shared mailbox" },
    };
    assert.equal(first.mailbox.add({ from, message }), "stored");

    // Closing the first consumer must leave the shared Mailbox open for the second consumer.
    assert.equal(first.release(), 0);
    assert.equal(first.release(), 0, "release is idempotent");
    assert.equal(second.mailbox.page(0, 10).messages.length, 1);
    assert.equal(second.mailbox.pendingNotifications(0, 10).messages.length, 1);

    // Closing the final consumer closes the underlying database.
    assert.equal(second.release(), 0);
    assert.throws(() => second.mailbox.page(0, 10), /Mailbox is closed/);

    // Volatile pools never share instances across consumers.
    const volatilePool = new MailboxPool(undefined);
    const volA = volatilePool.acquire(fp, false);
    const volB = volatilePool.acquire(fp, false);
    assert.notEqual(volA.mailbox, volB.mailbox);
    volA.release();
    volB.release();
  });

  nodeIt(
    "CompletionSchedule.stopProbe stops idle ticks and CompletionCoordinator skips unbound settled scans",
    async (t) => {
      t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      let probes = 0;
      const schedule = new CompletionSchedule(
        () => undefined,
        () => {
          probes += 1;
        },
      );
      schedule.probeIn(1000);
      t.mock.timers.tick(2500);
      assert.equal(probes, 2);
      schedule.stopProbe();
      t.mock.timers.tick(60_000);
      assert.equal(probes, 2, "stopped probe must not fire idle interval ticks");
      schedule.probeIn(1000);
      t.mock.timers.tick(1000);
      assert.equal(probes, 3, "probe re-arms when active work resumes");
      schedule.cancel();
      t.mock.timers.reset();

      const cwd = makeTempDir(t, "ps-coord-settled-");
      let coordinator: CompletionCoordinator | undefined;
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          coordinator = new CompletionCoordinator(pi, new BackgroundReporter(() => undefined), () =>
            Promise.reject(new Error("observer unused")),
          );
        },
      });
      t.after(async () => {
        coordinator?.close();
        await native.dispose();
      });
      assert.ok(coordinator !== undefined);
      const readdir = t.mock.method(fs, "readdirSync");
      syncBuiltinESMExports();
      try {
        coordinator.settled();
        assert.equal(readdir.mock.callCount(), 0, "unbound coordinator skips synchronous scan");
      } finally {
        readdir.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );

  nodeIt(
    "resolveSessionGitContext probes Git twice on cold config, once when warm, and skips non-repos",
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeTempDir(t, "ps-git-");
      const repo = path.join(root, "repo");
      const worktree = path.join(root, "wt");
      const unborn = path.join(root, "unborn");
      const plain = path.join(root, "plain");
      fs.mkdirSync(path.join(repo, "nested"), { recursive: true });
      fs.mkdirSync(plain, { recursive: true });
      fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
      execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
      execFileSync("git", ["init", "-q", "-b", "main", unborn], { stdio: "ignore" });
      for (const origin of [
        "https://first.example/team/repo.git",
        "https://mirror.example/repo.git",
      ]) {
        execFileSync("git", ["-C", repo, "config", "--add", "remote.origin.url", origin]);
      }
      execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qm",
          "init",
        ],
        { stdio: "ignore" },
      );
      execFileSync(
        "git",
        ["-C", repo, "worktree", "add", "-q", "-b", "feat/fast", worktree, "HEAD"],
        {
          stdio: "ignore",
        },
      );

      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const git = (cwd: string, ...args: string[]) =>
        execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const checkBranch = async (cwd: string, expectedCalls = 1) => {
        const before = countCalls();
        const commonDir = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
        assert.deepEqual(await resolveSessionGitContext(cwd), {
          cwd,
          projectId: hash("sha256", `git:${fs.realpathSync(commonDir)}`, "hex"),
          repoKey: hash("sha256", "first.example/team/repo", "hex"),
          gitRepo: "repo",
          gitBranch: git(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
        });
        assert.equal(countCalls(), before + expectedCalls, cwd);
      };
      const fakeBin = path.join(root, "fake-bin");
      const gitCalls = path.join(root, "git-calls.log");
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(
        path.join(fakeBin, "git"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitCalls)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
        { mode: 0o755 },
      );
      const countCalls = () =>
        fs.existsSync(gitCalls)
          ? fs.readFileSync(gitCalls, "utf8").trim().split("\n").filter(Boolean).length
          : 0;
      const previousPath = process.env["PATH"];
      process.env["PATH"] = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
      try {
        await checkBranch(path.join(repo, "nested"), 2);
        await checkBranch(worktree);
        const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
        fs.writeFileSync(
          path.join(worktree, ".git"),
          `gitdir: ${path.relative(fs.realpathSync(worktree), gitDir)}\n`,
        );
        const alias = path.join(repo, "linked");
        fs.symlinkSync(worktree, alias, "dir");
        await checkBranch(alias);
        const symlinkRepo = path.join(root, "symlink-repo");
        fs.mkdirSync(symlinkRepo);
        fs.symlinkSync(path.join(repo, ".git"), path.join(symlinkRepo, ".git"), "dir");
        await checkBranch(symlinkRepo);
        git(repo, "pack-refs", "--all");
        await checkBranch(repo);
        await checkBranch(worktree);
        const beforePlain = countCalls();
        assert.deepEqual(await resolveSessionGitContext(plain), {
          cwd: plain,
          projectId: hash("sha256", `cwd:${plain}`, "hex"),
        });
        assert.equal(countCalls(), beforePlain);

        const unbornCtx = await resolveSessionGitContext(unborn);
        assert.equal(unbornCtx.gitRepo, "unborn");
        assert.equal(unbornCtx.gitBranch, "main");

        const bare = path.join(repo, "bare.git");
        git(repo, "clone", "-q", "--bare", repo, bare);
        const beforeBare = countCalls();
        const bareCtx = await resolveSessionGitContext(path.join(bare, "objects"));
        assert.equal(bareCtx.gitRepo, "bare");
        assert.equal(bareCtx.gitBranch, "main");
        assert.ok(countCalls() > beforeBare, "nested bare repository delegates to Git");

        git(repo, "tag", "main");
        await checkBranch(repo);
        git(repo, "pack-refs", "--all");
        await checkBranch(repo);

        git(worktree, "config", "core.abbrev", "12");
        git(worktree, "switch", "--detach", "--quiet");
        const beforeDetached = countCalls();
        const detached = await resolveSessionGitContext(worktree);
        assert.equal(detached.gitBranch, git(worktree, "rev-parse", "--short", "HEAD"));
        assert.ok(countCalls() > beforeDetached, "detached HEAD delegates to Git");
      } finally {
        if (previousPath === undefined) {
          delete process.env["PATH"];
        } else {
          process.env["PATH"] = previousPath;
        }
      }
    },
  );

  nodeIt(
    "resolveSessionGitContext rejects ambiguous multiline git directory paths without cross-repo projectId collision",
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeTempDir(t, "ps-git-multiline-");
      const alpha = path.join(root, "team\nalpha");
      const beta = path.join(root, "team\nbeta");
      for (const dir of [alpha, beta]) {
        fs.mkdirSync(dir, { recursive: true });
        execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "ignore" });
        execFileSync(
          "git",
          [
            "-C",
            dir,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "init",
            "--allow-empty",
          ],
          { stdio: "ignore" },
        );
      }

      const alphaCtx = await resolveSessionGitContext(alpha);
      const betaCtx = await resolveSessionGitContext(beta);
      assert.equal(alphaCtx.gitRepo, undefined);
      assert.equal(alphaCtx.gitBranch, undefined);
      assert.equal(betaCtx.gitRepo, undefined);
      assert.equal(betaCtx.gitBranch, undefined);
      assert.notEqual(
        alphaCtx.projectId,
        betaCtx.projectId,
        "distinct newline-containing repos must not collide on prefix",
      );
    },
  );

  nodeIt(
    "IntercomSessionEvents refreshes git context on settlement while skipping empty delivery timers",
    async (t) => {
      const cwd = makeTempDir(t, "ps-events-settled-");
      let gitRefreshes = 0;
      let schedules = 0;
      const holder: {
        ctx?: Awaited<ReturnType<typeof createNativeSessionFixture>>["context"];
      } = {};
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          const lifecycle = {
            agentSettled: () => undefined,
            agentStart: () => undefined,
            clear: () => undefined,
            currentSessionId: "sess-1",
            generation: 1,
            hasNewExplicitContextReset: () => false,
            identity: () => ({ name: "test", cwd }),
            invalidate: () => undefined,
            live: () => holder.ctx ?? null,
            recordTurnOutcome: () => false,
            selectModel: () => undefined,
            setActiveSubagents: () => false,
            start: () => 1,
            status: () => "idle",
            syncTurnError: () => undefined,
            toolEnd: () => undefined,
            toolStart: () => undefined,
            workingOn: undefined,
          };
          const connection = {
            active: null,
            cancelWakes: () => undefined,
            clearTimers: () => undefined,
            refreshGitContext: () => {
              gitRefreshes += 1;
            },
            setWorkingOn: () => undefined,
            shutdown: () => Promise.resolve(),
            start: () => undefined,
            syncIdentity: () => undefined,
            syncModel: () => undefined,
            syncStatus: () => undefined,
          };
          const journal = {
            clearNative: () => undefined,
            consume: () => undefined,
            hasQueued: false,
            prepareReload: () => undefined,
            reconcileConsumed: () => undefined,
            releaseNative: () => undefined,
            reset: () => undefined,
          };
          const delivery = {
            clearTimer: () => undefined,
            drain: () => Promise.resolve(),
            flush: () => undefined,
            redeliver: () => Promise.resolve(),
            reset: () => undefined,
            restoring: undefined,
            schedule: () => {
              schedules += 1;
            },
            start: () => Promise.resolve(),
          };
          new IntercomSessionEvents(pi, { lifecycle, connection, delivery, journal }).register();
        },
      });
      holder.ctx = native.context;
      t.after(async () => {
        await native.dispose();
      });

      await native.session.extensionRunner.emit({
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "read",
        args: {},
      });
      await native.session.extensionRunner.emit({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "read",
        result: {},
        isError: false,
      });
      await native.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
      assert.equal(gitRefreshes, 1, "settlement still detects external branch switches");
      assert.equal(schedules, 0, "empty queue must not arm delivery.schedule(0)");
    },
  );

  nodeIt(
    "readAgyLastMessage reads large transcripts from tail in bounded chunks across UTF-8 boundaries",
    (t) => {
      const dir = makeTempDir(t, "ps-agy-tail-");
      const transcriptPath = path.join(dir, "transcript.jsonl");
      const fullPath = path.join(dir, "transcript_full.jsonl");
      const fillerLines: string[] = [];
      const padding = "界👩‍💻".repeat(400);
      for (let i = 1; i <= 80; i += 1) {
        fillerLines.push(
          JSON.stringify({
            step_index: i,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: `step-${i}-${padding}`,
          }),
        );
      }
      fillerLines.push(
        JSON.stringify({
          step_index: 81,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "truncated preview",
          truncated_fields: ["content"],
        }),
      );
      fs.writeFileSync(transcriptPath, `${fillerLines.join("\n")}\n`);

      const fullLines = fillerLines.slice(0, -1);
      fullLines.push(
        JSON.stringify({
          step_index: 81,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "complete UTF-8 final response 界👩‍💻",
        }),
      );
      fs.writeFileSync(fullPath, `${fullLines.join("\n")}\n`);
      assert.ok(fs.statSync(transcriptPath).size > 128 * 1024);

      const readFileSpy = t.mock.method(fs, "readFileSync");
      syncBuiltinESMExports();
      try {
        const session: SessionInfo = { id: "agy-conv1", name: "agy", cwd: dir, model: "agy" };
        const result = readAgyLastMessage(transcriptPath, session, {});
        assert.ok(!("error" in result));
        assert.equal(result.entryId, "step-81");
        assert.equal(result.text, "complete UTF-8 final response 界👩‍💻");
        assert.equal(readFileSpy.mock.callCount(), 0, "tail reader must not call fs.readFileSync");
      } finally {
        readFileSpy.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );

  nodeIt(
    "a shared agent directory preserves live indexes from another runtime without routing to them",
    async (t) => {
      const dead = await deadPid();
      const root = makeTempDir(t, "ic-");
      const first = path.join(root, "a");
      t.mock.property(process, "env", {
        ...process.env,
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_INTERCOM_RUNTIME_DIR: first,
      });
      const live = {
        socketPath: agyControlSocketPath(process.pid),
        lsPid: process.pid,
        mcpPid: process.pid,
      };
      const deadLs = { socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: process.pid };
      writeConversationIndex("foreign-live", live);
      writeConversationIndex("foreign-ls", deadLs);
      writeConversationIndex("foreign-mcp", { ...live, mcpPid: dead });
      writeConversationIndex("foreign-dead", { ...deadLs, mcpPid: dead });
      writeConversationIndex("foreign-invalid", { ...live, mcpPid: -1 });

      process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(root, "b");
      assert.equal(readConversationIndex("foreign-live"), undefined);
      pruneStaleAgyFiles();
      assert.equal(fs.existsSync(agyConversationIndexPath("foreign-dead")), false);
      assert.equal(fs.existsSync(agyConversationIndexPath("foreign-invalid")), false);
      process.env["PI_INTERCOM_RUNTIME_DIR"] = first;
      assert.deepEqual(readConversationIndex("foreign-live"), live);
      assert.deepEqual(readConversationIndex("foreign-ls"), deadLs);
      assert.deepEqual(readConversationIndex("foreign-mcp"), { ...live, mcpPid: dead });
      pruneStaleAgyFiles();
      assert.equal(readConversationIndex("foreign-ls"), undefined);
      assert.equal(readConversationIndex("foreign-mcp"), undefined);
    },
  );

  nodeIt("conversation indexes require safe PIDs and the language server's own socket", () => {
    fs.mkdirSync(agyStateDir(), { recursive: true, mode: 0o700 });
    const id = "invalid-index";
    const file = agyConversationIndexPath(id);
    const valid = {
      lsPid: process.pid,
      mcpPid: process.pid,
      socketPath: agyControlSocketPath(process.pid),
    };
    fs.writeFileSync(file, JSON.stringify(valid));
    assert.deepEqual(readConversationIndex(id), valid);
    fs.writeFileSync(file, "{");
    assert.equal(readConversationIndex(id), undefined);
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(file), false);
    for (const invalid of [
      { socketPath: "/tmp/evil.sock" },
      { socketPath: agyControlSocketPath(process.pid + 1) },
      ...[-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].flatMap((pid) => [
        { lsPid: pid },
        { mcpPid: pid },
      ]),
    ]) {
      fs.writeFileSync(file, JSON.stringify({ ...valid, ...invalid }));
      assert.equal(readConversationIndex(id), undefined);
      pruneStaleAgyFiles();
      assert.equal(fs.existsSync(file), false);
    }
  });

  nodeIt(
    "pruneStaleAgyFiles removes dead-PID conv and wake files while keeping live entries",
    async (t) => {
      const expiredPid = await deadPid();
      const stateDir = agyStateDir();
      const wakeDir = agyWakeDir();
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(wakeDir, { recursive: true, mode: 0o700 });

      const deadConvId = "dead-conv-1001";
      const deadWakeOnlyId = "dead-wake-1002";
      const liveConvId = "live-conv-1003";
      const deadConvPath = agyConversationIndexPath(deadConvId);
      const liveConvPath = agyConversationIndexPath(liveConvId);
      const deadWakeByConvPath = agyWakeFilePath(deadConvId);
      const deadWakeByPidPath = agyWakeFilePath(deadWakeOnlyId);
      const liveWakePath = agyWakeFilePath(liveConvId);

      t.after(() => {
        for (const file of [
          deadConvPath,
          liveConvPath,
          deadWakeByConvPath,
          deadWakeByPidPath,
          liveWakePath,
        ]) {
          fs.rmSync(file, { force: true });
        }
      });

      fs.writeFileSync(
        deadWakeByConvPath,
        "ANTIGRAVITY_LS_ADDRESS=localhost:54321\nANTIGRAVITY_CSRF_TOKEN=tok\n",
        { mode: 0o600 },
      );
      fs.writeFileSync(
        deadConvPath,
        JSON.stringify({
          socketPath: agyControlSocketPath(expiredPid),
          lsPid: expiredPid,
          mcpPid: expiredPid,
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        deadWakeByPidPath,
        `ANTIGRAVITY_LS_ADDRESS=localhost:54322\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${expiredPid}\n`,
        { mode: 0o600 },
      );
      fs.writeFileSync(
        liveConvPath,
        JSON.stringify({
          socketPath: agyControlSocketPath(process.pid),
          lsPid: process.pid,
          mcpPid: process.pid,
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        liveWakePath,
        `ANTIGRAVITY_LS_ADDRESS=localhost:54323\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${process.pid}\n`,
        { mode: 0o600 },
      );

      pruneStaleAgyFiles();

      assert.equal(fs.existsSync(deadConvPath), false, "dead conv index pruned");
      assert.equal(
        fs.existsSync(deadWakeByConvPath),
        false,
        "dead wake file matching dead LS pruned",
      );
      assert.equal(fs.existsSync(deadWakeByPidPath), false, "dead wake file with dead PID pruned");
      assert.equal(fs.existsSync(liveConvPath), true, "live conv index preserved");
      assert.equal(fs.existsSync(liveWakePath), true, "live wake file preserved");
    },
  );

  nodeIt("prunes pre-boot wake files only without a live owner", (t) => {
    fs.mkdirSync(agyWakeDir(), { recursive: true, mode: 0o700 });
    const expired = agyWakeFilePath("prior-boot");
    const current = agyWakeFilePath("current-boot");
    const indexed = agyWakeFilePath("indexed-live");
    const liveIndex = agyConversationIndexPath("indexed-live");
    const byPid = agyWakeFilePath("pid-live");
    const link = agyWakeFilePath("linked-wake");
    const unrelated = path.join(agyWakeDir(), ".env");
    t.after(() => {
      for (const file of [expired, current, indexed, liveIndex, byPid, link, unrelated]) {
        fs.rmSync(file, { force: true });
      }
    });
    for (const file of [expired, current, indexed, unrelated]) {
      fs.writeFileSync(file, "no PID\n", { mode: 0o600 });
    }
    fs.mkdirSync(agyStateDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      liveIndex,
      JSON.stringify({
        socketPath: agyControlSocketPath(process.pid),
        lsPid: process.pid,
        mcpPid: process.pid,
      }),
      {
        mode: 0o600,
      },
    );
    fs.writeFileSync(byPid, `ANTIGRAVITY_LS_PID=${process.pid}\n`, { mode: 0o600 });
    fs.symlinkSync(unrelated, link);
    fs.utimesSync(current, 1, 1);
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(current), true, "current inode with preserved old mtime");

    // Move boot past the real filesystem timestamps, then refresh just one wake file.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + (os.uptime() + 60) * 1000 });
    fs.utimesSync(current, new Date(), new Date());
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(current), true);
    assert.equal(fs.existsSync(byPid), true, "a live PID takes precedence over inferred age");
    assert.equal(fs.existsSync(indexed), true, "a live language server takes precedence");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(unrelated), true);
  });

  nodeIt("AgyBridgeHub retires non-active peers when they become idle on Stop", async (t) => {
    const lsPid = 900000 + (process.pid % 10000);
    const hub = new AgyBridgeHub(lsPid);
    t.after(async () => {
      await hub.close();
    });
    const socketPath = await hub.start();
    assert.ok(socketPath !== null);

    const sendHook = async (payload: Record<string, unknown>) => {
      await new Promise<void>((resolve, reject) => {
        const sock = createConnection(socketPath);
        sock.once("error", reject);
        sock.on("connect", () => {
          sock.write(`${JSON.stringify({ type: "hook", payload })}\n`);
        });
        sock.once("data", () => {
          sock.end();
          resolve();
        });
      });
    };

    const convA = "conv-retire-aaaa";
    const convB = "conv-retire-bbbb";
    const convC = "conv-retire-cccc";
    await sendHook({
      hookEventName: "PreToolUse",
      conversationId: convA,
      toolCall: { name: "bash" },
    });
    await sendHook({ hookEventName: "SessionStart", conversationId: convB });
    await sendHook({ hookEventName: "Stop", conversationId: convB, fullyIdle: true });
    await sendHook({ hookEventName: "SessionStart", conversationId: convC });
    assert.equal(fs.existsSync(agyConversationIndexPath(convA)), true, "busy convA stayed alive");
    assert.equal(
      fs.existsSync(agyConversationIndexPath(convB)),
      false,
      "idle convB retired on switch",
    );
    assert.equal(fs.existsSync(agyConversationIndexPath(convC)), true, "active convC alive");

    // Stop with fullyIdle:false keeps convA working and does not retire idle peers.
    await sendHook({ hookEventName: "Stop", conversationId: convA, fullyIdle: false });
    assert.equal(
      fs.existsSync(agyConversationIndexPath(convA)),
      true,
      "convA stays alive while not fully idle",
    );

    // Once convA finishes its turn with Stop while convC is active, convA must retire immediately.
    await sendHook({ hookEventName: "Stop", conversationId: convA, fullyIdle: true });
    assert.equal(
      fs.existsSync(agyConversationIndexPath(convA)),
      false,
      "non-active convA retired on Stop",
    );
    assert.equal(fs.existsSync(agyConversationIndexPath(convC)), true, "active convC remains");
  });

  nodeIt(
    "InboundJournal keeps active entries separate from retired replay tombstones",
    async (t) => {
      const cwd = makeTempDir(t, "ps-journal-bounds-");
      let journal: InboundJournal | undefined;
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          journal = new InboundJournal(pi, { currentSessionId: "sess-1", live: () => null });
        },
      });
      t.after(async () => {
        await native.dispose();
      });
      assert.ok(journal !== undefined);
      const from: SessionInfo = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
      const makeEntry = (id: string) => ({
        from,
        message: {
          id,
          from: from.id,
          to: "pi-self",
          timestamp: 1,
          content: { text: id },
        },
        bodyText: id,
      });

      journal.remember(makeEntry("active-1"), "queued");
      journal.remember(makeEntry("active-2"), "native");
      for (let i = 0; i < 4500; i += 1) {
        journal.consume(`retired-${i}`);
      }

      assert.equal(journal.size, 2);
      assert.equal(journal.entries().length, 2);
      assert.equal(journal.queued().length, 1);
      assert.equal(
        journal.owns(makeEntry("retired-4499")),
        false,
        "recent retired ID stays tombstoned",
      );
      assert.equal(
        journal.owns(makeEntry("retired-0")),
        false,
        "earlier retired IDs remain tombstoned for the session replay guard",
      );
    },
  );

  nodeIt(
    "scanRangeFromTail handles multi-chunk lines, CRLF/UTF-8 boundaries, short reads, and empty ranges",
    (t) => {
      const dir = makeTempDir(t, "scan-tail-");
      const file = path.join(dir, "lines.txt");
      // Build a multi-chunk line (> 192 KiB) with CRLF and 4-byte UTF-8 across 64 KiB boundaries.
      const padA = "a".repeat(65_534);
      const padB = "b".repeat(65_535);
      const longLine = `${padA}🐈${padB}`;
      const content = `first\r\n${longLine}\r\nthird-tail`;
      fs.writeFileSync(file, content, "utf8");
      const raw = Buffer.from(content, "utf8");
      const fd = fs.openSync(file, "r");
      t.after(() => fs.closeSync(fd));

      // 1. Empty range (end <= start) must not read from fd.
      let readCalls = 0;
      const origReadSync = fs.readSync;
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
        readCalls += 1;
        return origReadSync(...args);
      });
      syncBuiltinESMExports();
      const prefixOnly = scanRangeFromTail(
        { fd, start: 10, end: 10, prefix: Buffer.from("pref") },
        () => false,
      );
      assert.equal(readCalls, 0);
      assert.equal(prefixOnly.toString("utf8"), "pref");
      t.mock.restoreAll();
      syncBuiltinESMExports();

      // 2. Multi-chunk scan preserves exact lines, offsets, CRLF, UTF-8, and trailing buffer.
      const rows: Array<{ line: string; offset: number }> = [];
      const trailing = scanRangeFromTail({ fd, start: 0, end: raw.length }, (line, byteOffset) => {
        rows.push({ line, offset: byteOffset });
        return false;
      });
      assert.equal(trailing.toString("utf8"), "third-tail");
      assert.deepEqual(rows, [
        { line: "third-tail", offset: raw.indexOf("third-tail") },
        { line: longLine, offset: Buffer.byteLength("first\r\n") },
        { line: "first", offset: 0 },
      ]);

      // 3. Short fs.readSync calls (returning at most 19 bytes per call) reconstruct every byte.
      const shortFile = path.join(dir, "short.txt");
      const shortContent = "alpha\r\nbeta-🐈-gamma\ndelta";
      fs.writeFileSync(shortFile, shortContent, "utf8");
      const shortRaw = Buffer.from(shortContent, "utf8");
      const shortFd = fs.openSync(shortFile, "r");
      t.after(() => fs.closeSync(shortFd));
      let shortReadCalls = 0;
      const realReadSync = fs.readSync;
      t.mock.method(
        fs,
        "readSync",
        (
          targetFd: number,
          buf: NodeJS.ArrayBufferView,
          offset: number,
          length: number,
          position: fs.ReadPosition | null,
        ) => {
          shortReadCalls += 1;
          return realReadSync(targetFd, buf, offset, Math.min(length, 19), position);
        },
      );
      syncBuiltinESMExports();
      const shortRows: Array<{ line: string; offset: number }> = [];
      const shortTrailing = scanRangeFromTail(
        { fd: shortFd, start: 0, end: shortRaw.length },
        (line, byteOffset) => {
          shortRows.push({ line, offset: byteOffset });
          return false;
        },
      );
      assert.ok(
        shortReadCalls > 1,
        `Expected multiple short readSync calls, got ${shortReadCalls}`,
      );
      assert.equal(shortTrailing.toString("utf8"), "delta");
      assert.deepEqual(shortRows, [
        { line: "delta", offset: shortRaw.indexOf("delta") },
        { line: "beta-🐈-gamma", offset: Buffer.byteLength("alpha\r\n") },
        { line: "alpha", offset: 0 },
      ]);
    },
  );

  nodeIt(
    "pruneStaleAgyFiles rejects non-decimal wake PIDs and keeps live-PID wake files despite dead conv index",
    async (t) => {
      const dead = await deadPid();
      const stateDir = agyStateDir();
      const wakeDir = agyWakeDir();
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(wakeDir, { recursive: true, mode: 0o700 });

      // Live PID wake file alongside a dead conversation index with newer mtime must survive.
      const liveConvId = "live-wake-dead-idx";
      const liveConvPath = agyConversationIndexPath(liveConvId);
      const liveWakePath = agyWakeFilePath(liveConvId);
      t.after(() => {
        fs.rmSync(liveConvPath, { force: true });
        fs.rmSync(liveWakePath, { force: true });
      });
      fs.writeFileSync(
        liveWakePath,
        `ANTIGRAVITY_LS_ADDRESS=localhost:54399\nANTIGRAVITY_CSRF_TOKEN=tok\nANTIGRAVITY_LS_PID=${process.pid}\n`,
        { mode: 0o600 },
      );
      fs.writeFileSync(
        liveConvPath,
        JSON.stringify({ socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: dead }),
        { mode: 0o600 },
      );
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(liveConvPath, future, future);

      // Non-decimal PIDs (hex, scientific, signed) must not be treated as live PIDs.
      const hexConvId = "nondecimal-pid-wake";
      const hexConvPath = agyConversationIndexPath(hexConvId);
      const hexWakePath = agyWakeFilePath(hexConvId);
      t.after(() => {
        fs.rmSync(hexConvPath, { force: true });
        fs.rmSync(hexWakePath, { force: true });
      });
      fs.writeFileSync(hexWakePath, `ANTIGRAVITY_LS_PID=0x${process.pid.toString(16)}\n`, {
        mode: 0o600,
      });
      fs.writeFileSync(
        hexConvPath,
        JSON.stringify({ socketPath: agyControlSocketPath(dead), lsPid: dead, mcpPid: dead }),
        { mode: 0o600 },
      );
      fs.utimesSync(hexConvPath, future, future);

      pruneStaleAgyFiles();

      assert.equal(fs.existsSync(liveConvPath), false, "dead conv index is pruned");
      assert.equal(
        fs.existsSync(liveWakePath),
        true,
        "live-PID wake file survives dead conv index",
      );
      assert.equal(
        fs.existsSync(hexWakePath),
        false,
        "hex PID is ignored so stale wake file is pruned via dead conv index",
      );

      // writeConversationIndex cleans up its temp file when rename fails.
      const dirCollisionId = "rename-fail-conv";
      const targetAsDir = agyConversationIndexPath(dirCollisionId);
      fs.mkdirSync(targetAsDir, { recursive: true });
      t.after(() => fs.rmSync(targetAsDir, { recursive: true, force: true }));
      assert.throws(() =>
        writeConversationIndex(dirCollisionId, {
          socketPath: agyControlSocketPath(process.pid),
          lsPid: process.pid,
          mcpPid: process.pid,
        }),
      );
      const leftoverTemps = fs
        .readdirSync(stateDir)
        .filter((name) => name.startsWith(`.conv-${dirCollisionId}.`));
      assert.deepEqual(leftoverTemps, []);
    },
  );
});
