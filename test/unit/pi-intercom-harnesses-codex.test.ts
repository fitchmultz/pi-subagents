import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { CodexAppServerPool, withCodexAppServer } from "../../src/pi-intercom/codex/app-server.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { resolveCodexLaunch, sendViaCodexQueue } from "../../src/pi-intercom/codex/wake.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { createManagedCodexPeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { json, record, text } from "../support/assertions.ts";
import { waitFor } from "../support/pi-intercom-harnesses.ts";

nodeTest(
  "Codex retries failed turns through idle delivery, preserving notes and cancellation",
  async (t) => {
    const deliveries: string[] = [];
    const result = Promise.withResolvers<{ ok: boolean }>();
    const peer = new ExternalPeer(
      "codex-retry",
      loadConfig(() => undefined),
      {
        harness: "codex",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, body, context) => {
          assert.equal(context.isIdle, true);
          deliveries.push(body);
          return result.promise;
        },
        readLastMessage: () => assert.fail("unexpected read"),
      },
      { cwd: text(process.env["HOME"]) },
    );
    t.after(() => peer.close());
    const event = (hookEventName: string, status?: string) =>
      applyCodexHookEvent(peer, { hookEventName, status }, { closePeer: () => undefined });
    const committed: string[] = [];
    event("PreModelRequest");
    peer.queue.enqueue("note", "Child run completed", { onDrain: () => committed.push("note") });
    peer.queue.enqueue("work", "Work", { onDrain: () => committed.push("work") });
    event("Interrupt");
    assert.equal(peer.queue.length, 2);
    assert.deepEqual(deliveries, []);
    event("PreModelRequest");
    event("PostModelRequest", "failed");
    assert.deepEqual(deliveries, ["Child run completed\n\n---\n\nWork"]);
    assert.equal(peer.canRetireWhenIdle, false);
    assert.deepEqual(committed, []);
    result.resolve({ ok: false });
    await result.promise;
    assert.deepEqual(committed, []);
    const retry = event("UserPromptSubmit");
    assert.equal(retry.batch?.text, "Child run completed\n\n---\n\nWork");
    retry.batch.commit();
    assert.deepEqual(committed, ["note", "work"]);
    peer.queue.enqueue("late", "Closed before rollback");
    const pending = event("Stop");
    assert.ok(pending.batch);
    await peer.close();
    pending.batch.rollback();
    pending.onRollback?.();
    assert.equal(deliveries.length, 1);
  },
);

const DESKTOP_CODEX_DIR =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS";

nodeTest("Codex launch preserves unset PATH behavior", (t) => {
  t.mock.property(process, "env", { ...process.env });
  delete process.env["PI_INTERCOM_CODEX_EXE"];
  delete process.env["PATH"];
  const defaultLaunch = resolveCodexLaunch();
  assert.equal(
    defaultLaunch.env["PATH"],
    process.platform === "darwin"
      ? `/usr/bin:/bin:/usr/sbin:/sbin${path.delimiter}${DESKTOP_CODEX_DIR}`
      : undefined,
  );

  process.env["PI_INTERCOM_CODEX_EXE"] = "/env/codex";
  assert.equal(resolveCodexLaunch().env["PATH"], undefined);
  assert.equal(resolveCodexLaunch({ codexExe: "/custom/codex" }).env["PATH"], undefined);
});

nodeTest("Codex queue resolves relative and empty PATH entries from options.cwd", async (t) => {
  const dir = mkdtempSync(path.join(text(process.env["HOME"]), "codex-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "queue.jsonl");
  const script = [
    `#!${process.execPath}`,
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");`,
  ].join("\n");
  writeFileSync(path.join(bin, "codex"), script, { mode: 0o755 });
  writeFileSync(path.join(dir, "codex"), script, { mode: 0o755 });
  t.mock.property(process, "env", { ...process.env });
  delete process.env["PI_INTERCOM_CODEX_EXE"];
  const expectedPath = (value: string) =>
    process.platform === "darwin" ? `${value}${path.delimiter}${DESKTOP_CODEX_DIR}` : value;

  for (const [input, thread, message] of [
    ["bin", "thread-relative", "hello relative"],
    ["", "thread-empty", "hello cwd"],
  ] as const) {
    process.env["PATH"] = input;
    assert.deepEqual(await sendViaCodexQueue(thread, message, { cwd: dir, codexHome: dir }), {
      ok: true,
    });
    const entry = record(json(fs.readFileSync(log, "utf8").trim()));
    assert.deepEqual(entry["argv"], ["queue", "--thread", thread, "--message", message]);
    assert.equal(entry["path"], expectedPath(input));
    assert.equal(entry["codexHome"], dir);
    assert.equal(fs.realpathSync(text(entry["cwd"])), fs.realpathSync(dir));
    rmSync(log);
  }
});

nodeTest(
  "Codex queue and app-server honor override precedence without Desktop fallback",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env["HOME"]), "codex-override-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pathBin = path.join(dir, "path-bin");
    mkdirSync(pathBin);
    const logs = {
      path: path.join(dir, "path.jsonl"),
      env: path.join(dir, "env.jsonl"),
      explicit: path.join(dir, "explicit.jsonl"),
    };
    const writeFake = (file: string, marker: string, log: string) => {
      writeFileSync(
        file,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          `const log = ${JSON.stringify(log)};`,
          `const marker = ${JSON.stringify(marker)};`,
          'if (process.argv[2] === "queue") {',
          '  appendFileSync(log, JSON.stringify({ kind: "queue", marker, path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");',
          '} else if (process.argv[2] === "app-server") {',
          '  appendFileSync(log, JSON.stringify({ kind: "app-server", marker, path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");',
          '  createInterface({ input: process.stdin }).on("line", (line) => {',
          "    const message = JSON.parse(line);",
          "    if (message.id !== undefined) {",
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n");',
          "    }",
          "  });",
          "}",
        ].join("\n"),
        { mode: 0o755 },
      );
    };
    writeFake(path.join(pathBin, "codex"), "path", logs.path);
    const envExe = path.join(dir, "env-codex.mjs");
    writeFake(envExe, "env", logs.env);
    const explicitExe = path.join(dir, "explicit-codex.mjs");
    writeFake(explicitExe, "explicit", logs.explicit);
    t.mock.property(process, "env", { ...process.env });
    process.env["PATH"] = pathBin;
    delete process.env["PI_INTERCOM_CODEX_EXE"];

    const defaultPath =
      process.platform === "darwin" ? `${pathBin}${path.delimiter}${DESKTOP_CODEX_DIR}` : pathBin;
    for (const [marker, log, expectedPath, env, codexExe] of [
      ["path", logs.path, defaultPath, undefined, undefined],
      ["env", logs.env, pathBin, envExe, undefined],
      ["explicit", logs.explicit, pathBin, envExe, explicitExe],
    ] as const) {
      if (env !== undefined) {
        process.env["PI_INTERCOM_CODEX_EXE"] = env;
      }
      assert.deepEqual(
        await sendViaCodexQueue(`thread-${marker}`, "msg", { cwd: dir, codexHome: dir, codexExe }),
        { ok: true },
      );
      await withCodexAppServer(dir, codexExe, async () => undefined);
      const entries = fs.readFileSync(log, "utf8").trim().split("\n").map(json);
      assert.deepEqual(
        entries,
        ["queue", "app-server"].map((kind) => ({
          kind,
          marker,
          path: expectedPath,
          codexHome: dir,
        })),
      );
    }
  },
);

nodeTest("harness hub rejects Codex hook payloads with mismatched thread IDs", async (t) => {
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
  const socket = await hub.start();
  assert.ok(socket !== null);
  t.after(() => hub.close());
  const started = t.mock.method(ExternalPeer.prototype, "start", () => undefined);
  const reply = await readLineFromSocket(
    socket,
    JSON.stringify({
      type: "hook",
      harness: "codex",
      payload: {
        hook_event_name: "PreModelRequest",
        thread_id: "review-thread-1234",
        session_id: "main-thread-1234",
        cwd: text(process.env["HOME"]),
      },
    }),
    2000,
  );
  assert.ok(reply.line !== undefined);
  assert.deepEqual(json(reply.line), {});
  assert.equal(started.mock.callCount(), 0);
});

nodeTest("Codex PreToolUse and PostToolUse preserve peer cwd", async (t) => {
  const root = text(process.env["HOME"]);
  const toolCwd = path.join(root, "tool-workdir");
  const peer = new ExternalPeer(
    "codex-cwd-preserve-1234",
    loadConfig(() => undefined),
    {
      harness: "codex",
      wakeStatusNote: () => "fixture",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: root },
  );
  t.after(() => peer.close());
  const transport = await peer.ensureConnected();
  const callbacks = { closePeer: () => undefined };
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({ hook_event_name: "SessionStart", workspace_cwd: root, cwd: root }),
    callbacks,
  );
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({
      hook_event_name: "PreToolUse",
      workspace_cwd: toolCwd,
      cwd: toolCwd,
      tool_name: "shell",
    }),
    callbacks,
  );
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({
      hook_event_name: "PostToolUse",
      workspace_cwd: toolCwd,
      cwd: toolCwd,
      tool_name: "shell",
    }),
    callbacks,
  );
  const row = await waitFor(async () => {
    const current = (await transport.listSessions()).find((session) => session.id === peer.peerId);
    return current?.status === "working" ? current : undefined;
  });
  assert.equal(row.cwd, root);
});

nodeTest(
  "Codex compaction requests are ignored and retries clear transient failures",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const deliveries: string[] = [];
    const peer = new ExternalPeer(
      "codex-compaction-1234",
      loadConfig(() => undefined),
      {
        harness: "codex",
        wakeStatusNote: () => "fixture",
        deliverWake: async (_id, _title, body) => {
          deliveries.push(body);
          return { ok: true };
        },
        readLastMessage: (_id, _path, session) => ({
          session,
          entryId: null,
          text: "",
          offset: 0,
          totalLength: 0,
        }),
      },
      { cwd },
    );
    t.after(() => peer.close());
    const transport = await peer.ensureConnected();
    const callbacks = { closePeer: () => undefined };
    const event = (payload: Readonly<Record<string, unknown>>) =>
      applyCodexHookEvent(peer, parseCodexHookInput(payload), callbacks);

    event({ hook_event_name: "SessionStart" });
    event({ hook_event_name: "PreModelRequest", kind: "background_compaction", attempt_number: 1 });
    assert.equal(peer.currentStatus, "idle");
    peer.queue.enqueue("queued-note", "queued note");
    event({
      hook_event_name: "PostModelRequest",
      kind: "foreground_compaction",
      attempt_number: 1,
      status: "failed",
      error: "compaction failed",
    });
    assert.equal(peer.currentStatus, "idle");
    assert.deepEqual(deliveries, []);
    assert.equal(peer.queue.length, 1);

    event({ hook_event_name: "PreModelRequest", kind: "sampling", attempt_number: 1 });
    assert.equal(peer.currentStatus, "thinking");
    event({
      hook_event_name: "PostModelRequest",
      kind: "sampling",
      attempt_number: 1,
      status: "failed",
      error: "quota exceeded",
    });
    assert.deepEqual(deliveries, ["queued note"]);
    await waitFor(async () =>
      (await transport.listSessions()).find(
        (row) => row.id === peer.peerId && row.lastTurnError === "quota exceeded",
      ),
    );
    event({ hook_event_name: "PreModelRequest", kind: "sampling", attempt_number: 2 });
    assert.equal(peer.currentStatus, "thinking");
    await waitFor(async () => {
      const row = (await transport.listSessions()).find((session) => session.id === peer.peerId);
      return row?.status === "thinking" && row.lastTurnError === undefined ? row : undefined;
    });
  },
);

nodeTest("a managed Codex peer wakes from its updated cwd", async (t) => {
  const initialCwd = mkdtempSync(path.join(text(process.env["HOME"]), "codex-cwd-a-"));
  const updatedCwd = mkdtempSync(path.join(text(process.env["HOME"]), "codex-cwd-b-"));
  const codexHome = mkdtempSync(path.join(text(process.env["HOME"]), "codex-home-"));
  const binDir = path.join(updatedCwd, "bin");
  mkdirSync(binDir, { recursive: true });
  const argsFile = path.join(updatedCwd, "codex-cwd.txt");
  const fakeCodexBin = path.join(binDir, "codex");
  writeFileSync(
    fakeCodexBin,
    `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
const target = ${JSON.stringify(argsFile)};
writeFileSync(target + ".tmp", process.cwd());
renameSync(target + ".tmp", target);
`,
    { mode: 0o755 },
  );
  const prevPath = process.env["PATH"];
  const prevCodexExe = process.env["PI_INTERCOM_CODEX_EXE"];
  process.env["PATH"] = "bin";
  delete process.env["PI_INTERCOM_CODEX_EXE"];
  const pool = new CodexAppServerPool();
  t.after(() => {
    pool.closeAll();
    if (prevPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = prevPath;
    }
    if (prevCodexExe === undefined) {
      delete process.env["PI_INTERCOM_CODEX_EXE"];
    } else {
      process.env["PI_INTERCOM_CODEX_EXE"] = prevCodexExe;
    }
    rmSync(initialCwd, { recursive: true, force: true });
    rmSync(updatedCwd, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  });

  const entry = createManagedCodexPeer({
    config: loadConfig(() => undefined),
    appServers: pool,
    sessionId: "codex-live-cwd-1234",
    codexHome,
    initial: { cwd: initialCwd },
  });
  t.after(() => entry.peer.close());
  entry.peer.updateMetadata({ cwd: updatedCwd });
  assert.equal(entry.peer.currentCwd, updatedCwd);
  entry.peer.queue.enqueue("m1", "wake with updated cwd");
  entry.peer.deliverQueuedWake();
  // Commit follows successful child exit. File creation alone can precede the first write.
  await waitFor(() => (entry.peer.queue.hasPending ? undefined : true), 3000);
  assert.equal(fs.realpathSync(fs.readFileSync(argsFile, "utf8")), fs.realpathSync(updatedCwd));
});
