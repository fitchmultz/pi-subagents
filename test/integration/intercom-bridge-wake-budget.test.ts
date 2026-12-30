import "../support/isolated-home.ts";
import { test as nodeTest, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  bridgeApi,
  exec,
  parseCredential,
  start,
  stop,
  type BridgeApi,
  type Credential,
} from "../support/intercom-bridge.ts";
import { json, numberValue, readJson, record, records, text } from "../support/assertions.ts";

const repo = resolve(import.meta.dirname, "../..");

async function fixture(t: TestContext, identities = 1, realClock = false) {
  const root = mkdtempSync("/tmp/pib-budget-");
  const oldAgent = process.env["PI_CODING_AGENT_DIR"];
  const oldTmp = process.env["TMPDIR"];
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => {
    if (oldAgent === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = oldAgent;
    }
    if (oldTmp === undefined) {
      delete process.env["TMPDIR"];
    } else {
      process.env["TMPDIR"] = oldTmp;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    HOME: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    PI_CODING_AGENT_DIR: join(root, "agent"),
  };
  const keys = join(root, "keys");
  const credentials: Credential[] = [];
  for (let index = 0; index < identities; index++) {
    const result = await exec(
      process.execPath,
      [
        join(repo, "scripts/intercom-bridge-credentials.mjs"),
        index === 0 ? "init" : "issue",
        keys,
        `bot-${index}`,
        "--cwd",
        root,
      ],
      { env },
    );
    credentials.push(parseCredential(json(result.stdout)));
  }
  const configPath = join(keys, "config.json");
  const config = record(readJson(configPath));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const requests: { readonly path: string | undefined; readonly body: unknown }[] = [];
  const headers: Record<string, string> = {};
  const receiver = { status: 503, body: "", headers };
  const server = createServer(
    { cert: readFileSync(text(config["cert"])), key: readFileSync(text(config["key"])) },
    (req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        requests.push({ path: req.url, body: JSON.parse(body) as unknown });
        res.writeHead(receiver.status, receiver.headers);
        res.end(receiver.body);
      });
    },
  );
  cleanup.defer(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: t.signal });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  for (const [index, client] of records(config["clients"]).entries()) {
    const envFile = join(root, `wake-${index}.env`);
    writeFileSync(
      envFile,
      `GROK_WAKE_WEBHOOK_URL=https://127.0.0.1:${address.port}/${index === 1 ? "other" : "wake"}\nGROK_WAKE_WEBHOOK_KEY=${index === 2 ? "another-secret" : "fixture-secret"}\n`,
      { mode: 0o600 },
    );
    client["wake"] = { envFile };
  }
  config["stateDir"] = stateDir;
  config["port"] = 0;
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const [primaryCredential] = credentials;
  assert.ok(primaryCredential !== undefined, "expected a generated bridge credential");
  const helperEnv = {
    ...env,
    NODE_EXTRA_CA_CERTS: primaryCredential.ca,
    PI_FIXTURE_CLOCK_FILE: join(root, "fixture-clock"),
  };
  const broker = start("src/pi-intercom/broker/broker.ts", [], env);
  cleanup.defer(() => stop(broker.child));
  await broker.wait(/Intercom broker started/);
  // IntercomClient paths are resolved from this process's environment.
  process.env["PI_CODING_AGENT_DIR"] = env.PI_CODING_AGENT_DIR;
  process.env["TMPDIR"] = root;
  const peer = new IntercomClient();
  peer.on("error", () => {
    /* Teardown owns broker shutdown. */
  });
  cleanup.defer(() => peer.disconnect());
  await peer.connect({ name: "sender", cwd: root, model: "fixture" });
  let bridge = start(
    realClock ? "src/pi-intercom/bridge.ts" : "test/fixtures/intercom-bridge-clock.ts",
    ["--config", configPath],
    helperEnv,
  );
  cleanup.defer(() => stop(bridge.child));
  const apis: BridgeApi[] = [];
  const remoteIds: string[] = [];
  for (const credential of credentials) {
    const api = await bridgeApi(bridge, credential);
    apis.push(api);
    remoteIds.push(text((await api.api("register", {})).body["sessionId"]));
  }
  const quotaPath = join(stateDir, "wake-quota.sqlite");
  const clock = async (signal: NodeJS.Signals) => {
    const after = bridge.output().length;
    bridge.child.kill(signal);
    await bridge.wait(/"event":"fixture_clock"/, after);
  };
  const restart = async (extra: Readonly<NodeJS.ProcessEnv> = {}) => {
    await stop(bridge.child);
    bridge = start("test/fixtures/intercom-bridge-clock.ts", ["--config", configPath], {
      ...helperEnv,
      ...extra,
    });
    await bridge.wait(/"event":"listening"/);
    if (extra["PI_FIXTURE_CRASH_BEFORE_FETCH"] !== "1") {
      await clock("SIGALRM");
      // Restored registrations share one serial queue. Wait for real socket I/O
      // before advancing the clock again or the next connection can time out.
      for (let index = 0; index < identities; index++) {
        await bridge.wait(new RegExp(`"event":"registered","name":"bot-${index}"`));
      }
    }
    return bridge;
  };
  const rows = (sql: string) => {
    const db = new DatabaseSync(quotaPath);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };
  /** Each registered identity owns exactly one slot; restarts rebind api slots in place. */
  const api = (index: number) => {
    const value = apis[index];
    assert.ok(value !== undefined, `expected the api for identity ${index}`);
    return value;
  };
  const remoteId = (index: number) => {
    const value = remoteIds[index];
    assert.ok(value !== undefined, `expected the remote id for identity ${index}`);
    return value;
  };
  const credential = (index: number) => {
    const value = credentials[index];
    assert.ok(value !== undefined, `expected the credential for identity ${index}`);
    return value;
  };
  return {
    root,
    env,
    configPath,
    quotaPath,
    credentials,
    apis,
    remoteIds,
    requests,
    receiver,
    server,
    peer,
    clock,
    restart,
    rows,
    api,
    remoteId,
    credential,
    current: () => bridge,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function queue(f: Fixture, index: number, message: string) {
  const sent = await f.peer.send(f.remoteId(index), { text: message });
  await f.current().wait(new RegExp(`"messageId":"${sent.id}".*"result":"stored"`));
  return sent.id;
}

async function rearm(f: Fixture) {
  const after = f.current().output().length;
  f.current().child.kill("SIGHUP");
  await f.current().wait(/"event":"allowlist_reloaded","result":"accepted"/, after);
}

nodeTest(
  "one failed SQLite lease neither stalls another mailbox nor survives reconnection",
  async (t) => {
    const f = await fixture(t, 2);
    const bridge = f.current();
    f.receiver.status = 204;
    const fingerprint = f.credential(0).fingerprint256.replaceAll(":", "").toUpperCase();
    const lock = new DatabaseSync(join(f.root, "state", `${fingerprint}.sqlite`));
    try {
      lock.exec("BEGIN EXCLUSIVE");
      const failed = await f.peer.send(f.remoteId(0), { text: "cannot commit" });
      await bridge.wait(new RegExp(`"messageId":"${failed.id}".*"lossRecorded":false`));
      await bridge.wait(
        /"event":"session_closed","name":"bot-0".*"result":"mailbox_storage_failed"/,
      );
      const healthy = await queue(f, 1, "Wake while the other database is unavailable");
      await rearm(f);
      await f.clock("SIGWINCH");
      await bridge.wait(new RegExp(`"messageId":"${healthy}".*"result":"accepted"`));
      await f.api(1).api("ack", { ids: [healthy] });
    } finally {
      lock.close();
    }
    assert.equal((await f.api(0).api("register", {})).body["sessionId"], f.remoteId(0));
    const first = await queue(f, 0, "Wake the recovered peer");
    const second = await queue(f, 1, "Wake the unaffected peer again");
    for (const id of [first, second]) {
      await f.clock("SIGWINCH");
      await bridge.wait(new RegExp(`"messageId":"${id}".*"result":"accepted"`));
    }
    assert.deepEqual(
      f.requests.map((request) => request.path),
      ["/other", "/wake", "/other"],
    );
  },
);

nodeTest("a rejection in flight during re-arm cannot hold the reloaded endpoint", async (t) => {
  const f = await fixture(t);
  f.server.removeAllListeners("request");
  const partial = Promise.withResolvers<() => void>();
  let count = 0;
  f.server.on("request", (req, res) => {
    req.resume();
    if (++count === 1) {
      res.writeHead(400);
      res.write('{"success":false,');
      partial.resolve(() => res.end('"error":"Automation fixture is disabled"}'));
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  const id = await queue(f, 0, "posted before reload");
  await f.clock("SIGWINCH");
  const finish = await partial.promise;
  await rearm(f);
  finish();
  await f.current().wait(/"reason":"automation_disabled".*"disposition":"superseded"/);
  await f.clock("SIGUSR1");
  await f.current().wait(new RegExp(`"messageId":"${id}".*"result":"accepted"`));
  assert.equal(count, 2);
});

nodeTest(
  "a disabled endpoint stays held across restart; SIGHUP re-arms the same URL",
  async (t) => {
    const f = await fixture(t, 3);
    f.receiver.status = 400;
    f.receiver.body = JSON.stringify({
      success: false,
      error: "Automation fixture-id is disabled",
    });
    const held = await queue(f, 0, "held on this endpoint");
    await f.clock("SIGWINCH");
    await f.current().wait(/"reason":"automation_disabled"/);
    f.receiver.status = 204;
    await f.restart();
    await queue(f, 2, "separate credential on the disabled endpoint");
    const other = await queue(f, 1, "independent endpoint");
    await f.clock("SIGUSR2");
    await f.current().wait(new RegExp(`"messageId":"${other}".*"result":"accepted"`));
    assert.deepEqual(
      f.requests.map((request) => request.path),
      ["/wake", "/other"],
    );
    assert.deepEqual(
      (await (await bridgeApi(f.current(), f.credential(1))).api("ack", { ids: [other] })).body[
        "acked"
      ],
      [other],
    );
    await rearm(f);
    await f.clock("SIGWINCH");
    await f.clock("SIGWINCH");
    await f.current().wait(new RegExp(`"messageId":"${held}".*"result":"accepted"`));
  },
);

nodeTest(
  "a rejected credential leaves another credential on the same endpoint eligible",
  async (t) => {
    const f = await fixture(t, 3);
    f.receiver.status = 401;
    const denied = await queue(f, 0, "wrong key");
    const valid = await queue(f, 2, "different key");
    await f.clock("SIGWINCH");
    await f.current().wait(new RegExp(`"messageId":"${denied}".*"reason":"auth_rejected"`));
    f.receiver.status = 204;
    await f.clock("SIGWINCH");
    await f.clock("SIGWINCH");
    await f.current().wait(new RegExp(`"messageId":"${valid}".*"result":"accepted"`));
    assert.deepEqual(
      f.requests.map((req) => record(req.body)["message_id"]),
      [denied, valid],
    );
  },
);

nodeTest(
  "unclassified 400 parks on its fifth rejection; following mail proceeds and reload re-arms",
  async (t) => {
    const f = await fixture(t);
    f.receiver.status = 400;
    // A parseable disabled response prefix cannot classify an oversized body.
    f.receiver.body = JSON.stringify({
      success: false,
      error: "Automation fixture-id is disabled",
    }).padEnd(65537);
    const parked = await queue(f, 0, "unknown response");
    const next = await queue(f, 0, "following message");
    for (let attempt = 1; attempt <= 5; attempt++) {
      const after = f.current().output().length;
      await f.clock(attempt === 1 ? "SIGWINCH" : "SIGUSR2");
      await f
        .current()
        .wait(
          new RegExp(
            `"reason":"unclassified".*"disposition":"${attempt === 5 ? "parked_unclassified" : "retry"}"`,
          ),
          after,
        );
      assert.equal(f.requests.length, attempt);
      if (attempt === 2) {
        await f.restart();
      }
    }
    f.receiver.status = 204;
    await f.clock("SIGWINCH");
    await f.clock("SIGWINCH");
    await f.current().wait(new RegExp(`"messageId":"${next}".*"result":"accepted"`));
    assert.deepEqual(
      f.requests.map((req) => record(req.body)["message_id"]),
      [parked, parked, parked, parked, parked, next],
    );
    const { api } = await bridgeApi(f.current(), f.credential(0));
    assert.deepEqual((await api("ack", { ids: [next] })).body["acked"], [next]);
    assert.deepEqual(
      records((await api("inbox")).body["messages"]).map((row) => record(row["message"])["id"]),
      [parked],
    );
    await rearm(f);
    await f.clock("SIGWINCH");
    await f.current().wait(new RegExp(`"messageId":"${parked}".*"result":"accepted"`));
  },
);

nodeTest(
  "408, 429 and 503 retry, preserving both Retry-After forms through empty batches and restarts",
  async (t) => {
    const f = await fixture(t);
    f.receiver.status = 408;
    const first = await queue(f, 0, "request timeout");
    await f.clock("SIGWINCH");
    await f.current().wait(/"reason":"upstream_timeout"/);
    f.receiver.status = 429;
    f.receiver.headers["Retry-After"] = "720";
    await f.clock("SIGUSR1");
    await f.current().wait(/"reason":"rate_limited".*"retryAfterMs":720000/);
    const [attempt] = f.rows("SELECT MAX(attemptedAt) AS at FROM wake_attempts");
    assert.ok(attempt);
    assert.equal(
      f.rows("SELECT due FROM wake_retry_after")[0]?.["due"],
      numberValue(attempt["at"]) + 720000,
    );
    await f.api(0).api("ack", { ids: [first] });
    await f.restart();
    const fresh = await queue(f, 0, "mail after ACK and restart");
    await f.clock("SIGUSR2");
    await f.clock("SIGUSR2");
    assert.equal(f.requests.length, 2);
    const httpDate = new Date(numberValue(attempt["at"]) + 5400000).toUTCString();
    f.receiver.status = 503;
    f.receiver.body = JSON.stringify({ code: "team_ip_allowlist_unavailable" });
    f.receiver.headers["Retry-After"] = httpDate;
    await f.clock("SIGQUIT");
    await f.current().wait(/"reason":"server_error"/);
    assert.equal(f.rows("SELECT due FROM wake_retry_after")[0]?.["due"], Date.parse(httpDate));
    f.receiver.status = 204;
    await f.clock("SIGUSR2");
    assert.equal(f.requests.length, 3);
    await f.clock("SIGQUIT");
    await f.current().wait(new RegExp(`"messageId":"${fresh}".*"result":"accepted"`));
  },
);

nodeTest(
  "real mailbox commit reaches HTTPS just after ACK grace without consumer polling",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 1, true);
    const healthy = await f.peer.send(f.remoteId(0), { text: "already received by primary" });
    await f.current().wait(new RegExp(`"messageId":"${healthy.id}"`));
    assert.deepEqual((await f.api(0).api("ack", { ids: [healthy.id] })).body["acked"], [
      healthy.id,
    ]);
    const payload = "actionable large payload " + "x".repeat(150000);
    const started = performance.now();
    const cold = await f.peer.send(f.remoteId(0), { text: payload });
    await f.current().wait(new RegExp(`"messageId":"${cold.id}".*"result":"http_rejected"`));
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 1900, `ACK coordination grace: ${elapsed}ms`);
    assert.ok(elapsed < 6000, `event-driven cold latency: ${elapsed}ms`);
    assert.equal(f.requests.length, 1, "healthy ACK prevents fallback; cold mail alone wakes");
    const [healthyRequest] = f.requests;
    assert.ok(healthyRequest !== undefined, "expected the cold wake request");
    assert.equal(record(healthyRequest.body)["text"], payload);
    t.diagnostic(`real broker commit -> HTTPS result: ${elapsed.toFixed(0)}ms`);
  },
);

nodeTest(
  "FULL commit delay cannot shorten healthy consumer ACK grace",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 1, true);
    const timings: Record<string, number> = {};
    const receipts: Record<string, unknown> = {};
    const events = () =>
      f
        .current()
        .output()
        .split("\n")
        .flatMap((line) => {
          try {
            return [json(line)];
          } catch {
            // Stderr warnings and incomplete output are retained below, not parsed as owner receipts.
            return [];
          }
        });
    t.after(() => {
      const owner = events()
        .filter(
          (entry) =>
            typeof entry["event"] === "string" &&
            ["received", "request", "wake_delivery"].includes(entry["event"]),
        )
        .map(({ timestamp, event, requestId, messageId, result }) => ({
          timestamp,
          event,
          requestId,
          messageId,
          result,
        }));
      t.diagnostic(
        JSON.stringify({
          timings,
          receipts,
          owner,
          rawOwnerOutput: f.current().output().slice(-8192),
        }),
      );
    });
    const mailboxPath = join(
      f.root,
      "state",
      `${f.credential(0).fingerprint256.replaceAll(":", "").toUpperCase()}.sqlite`,
    );
    const locked = new DatabaseSync(mailboxPath);
    locked.exec("PRAGMA busy_timeout=1000; BEGIN EXCLUSIVE");
    const release = delay(900).then(() => {
      locked.exec("COMMIT");
      timings["lockReleaseMs"] = performance.now() - started;
      return;
    });
    const started = performance.now();
    let id: string;
    try {
      id = (
        await f.peer.send(f.remoteId(0), {
          text: "healthy fsynced intake after real SQLite contention",
        })
      ).id;
      receipts["messageId"] = id;
      await f.current().wait(new RegExp(`"messageId":"${id}".*"result":"stored"`));
      timings["receivedAt"] = numberValue(
        locked.prepare("SELECT receivedAt FROM mailbox WHERE id=?").get(id)?.["receivedAt"],
      );
    } finally {
      await release;
      locked.close();
    }
    const committed = performance.now();
    timings["commitWaitMs"] = committed - started;
    const storedAt = Date.parse(
      text(events().find((entry) => entry["messageId"] === id)?.["timestamp"]),
    );
    timings["storedAt"] = storedAt;
    timings["fullWriteWaitMs"] = storedAt - timings["receivedAt"];
    assert.ok(committed - started >= 800, "real SQLite writer contention delayed mailbox commit");
    assert.ok(
      storedAt - timings["receivedAt"] >= 800,
      "owner's FULL write actually waited on SQLite",
    );
    timings["inboxStartAfterObservedCommitMs"] = performance.now() - committed;
    const inbox = await f.api(0).api("inbox");
    timings["inboxResponseAfterObservedCommitMs"] = performance.now() - committed;
    receipts["inbox"] = { status: inbox.status, requestId: inbox.body["requestId"] };
    assert.equal(inbox.status, 200);
    const intake = inbox.body;
    assert.deepEqual(
      records(intake["messages"]).map((entry) => record(entry["message"])["id"]),
      [id],
    );
    const envelope = record(records(intake["messages"])[0]);
    assert.equal(record(envelope["from"])["id"], f.peer.sessionId);
    assert.deepEqual(record(record(envelope["message"])["content"]), {
      text: "healthy fsynced intake after real SQLite contention",
    });
    const fd = openSync(join(f.root, "primary-intake.json"), "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(intake));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    timings["fsyncCompleteAfterObservedCommitMs"] = performance.now() - committed;
    // The inbox response witnesses owner processing after storeReceive/changed. Check the actual
    // durable deadline, not whether 1400ms of deliberate sleep leaves enough CI time for TLS/fsync.
    const batches = f.rows("SELECT due, backoff FROM wake_batches");
    assert.equal(batches.length, 1, "owner published one initial grace for the fresh mailbox");
    const [initialBatch] = batches;
    assert.ok(initialBatch !== undefined, "expected one initial wake batch");
    assert.equal(initialBatch["backoff"], 0, "deadline is initial grace, not a retry");
    const due = numberValue(initialBatch["due"]);
    timings["due"] = due;
    timings["graceAfterStoredLogMs"] = due - storedAt;
    assert.ok(due >= storedAt + 2000, "FULL commit leaves the entire two-second ACK grace");
    timings["ackStartAfterObservedCommitMs"] = performance.now() - committed;
    const ack = await f.api(0).api("ack", { ids: [id] });
    timings["ackResponseAfterObservedCommitMs"] = performance.now() - committed;
    receipts["ack"] = { status: ack.status, requestId: ack.body["requestId"] };
    receipts["attemptsAfterAck"] = f.rows("SELECT attemptedAt FROM wake_attempts").length;
    receipts["requestsAfterAck"] = f.requests.length;
    assert.equal(ack.status, 200);
    assert.deepEqual(ack.body["acked"], [id]);
    const requestId = text(ack.body["requestId"]);
    await f.current().wait(new RegExp(`"requestId":"${requestId}".*"result":"ok"`));
    const ackEvents = events().filter((entry) => entry["requestId"] === requestId);
    assert.equal(ackEvents.length, 1);
    const [ackEvent] = ackEvents;
    assert.ok(ackEvent !== undefined, "expected one request event");
    assert.equal(ackEvent["event"], "request");
    assert.equal(ackEvent["result"], "ok");
    const ackAt = Date.parse(text(ackEvent["timestamp"]));
    timings["ackOwnerAfterStoredLogMs"] = ackAt - storedAt;
    // Response delivery/client scheduling can lag actual ACK processing. Its correlated owner
    // receipt is after durable ACK/reconciliation and before HTTP reply, the relevant boundary.
    assert.ok(ackAt < due, "owner processed successful primary ACK within post-commit grace");
    assert.equal(f.requests.length, 0, "FULL commit wait must not spend the primary's ACK grace");
    assert.equal(f.rows("SELECT attemptedAt FROM wake_attempts").length, 0);
    const cold = await f.peer.send(f.remoteId(0), {
      text: "cold wake witnesses processing beyond the prior ACK grace",
    });
    await f.current().wait(new RegExp(`"messageId":"${cold.id}".*"result":"http_rejected"`));
    timings["coldWitnessAfterObservedCommitMs"] = performance.now() - committed;
    const coldAt = Date.parse(
      text(
        events().find(
          (entry) => entry["messageId"] === cold.id && entry["event"] === "wake_delivery",
        )?.["timestamp"],
      ),
    );
    receipts["cold"] = { messageId: cold.id, timestamp: coldAt };
    assert.ok(coldAt >= due, "owner processed cold wake beyond the healthy mail's saved grace");
    assert.equal(f.rows("SELECT attemptedAt FROM wake_attempts").length, 1);
    assert.equal(
      f.requests.length,
      1,
      "actual owner transport witnesses no late fallback for healthy ACK",
    );
    const [coldRequest] = f.requests;
    assert.ok(coldRequest !== undefined, "expected the fallback wake request");
    assert.equal(record(coldRequest.body)["message_id"], cold.id);
  },
);

nodeTest(
  "wake-key reload preserves unread retry after owner timers and authenticated reattachment",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 3);
    const sent = await f.peer.send(f.remoteId(0), { text: "unACKed through wake-key rotation" });
    await f.current().wait(new RegExp(`"messageId":"${sent.id}".*"result":"stored"`));
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"http_rejected"/);
    const [attemptRow] = f.rows("SELECT attemptedAt FROM wake_attempts");
    assert.ok(attemptRow !== undefined, "expected a wake attempt row");
    const attemptTime = attemptRow["attemptedAt"];
    assert.ok(typeof attemptTime === "number");
    const envFile = join(f.root, "wake-0.env");
    writeFileSync(
      envFile,
      readFileSync(envFile, "utf8").replace("KEY=fixture-secret", "KEY=rotated-secret"),
      { mode: 0o600 },
    );
    const after = f.current().output().length;
    f.current().child.kill("SIGHUP");
    await f.current().wait(/"event":"allowlist_reloaded"/, after);
    await f.clock("SIGWINCH");
    assert.deepEqual(
      f.rows("SELECT due FROM wake_batches").map((row) => row["due"]),
      [attemptTime + 30000],
      "scheduled reconciliation must retain the original retry deadline without ACK",
    );
    const inbox = await f.api(0).api("inbox");
    assert.equal(inbox.status, 200);
    assert.equal(records(inbox.body["messages"]).length, 1);
    await f.clock("SIGWINCH");
    assert.deepEqual(
      f.rows("SELECT due FROM wake_batches").map((row) => row["due"]),
      [attemptTime + 30000],
    );
    assert.equal(
      f.requests.length,
      1,
      "reconnection cannot POST the same unread obligation four seconds later",
    );
  },
);

nodeTest(
  "all URLs/fingerprints share 20 durable attempts; reload, rotation, and crash cannot reset quota",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, 3);
    for (let index = 0; index < 20; index++) {
      const identity = index % 3;
      const sent = await f.peer.send(f.remoteId(identity), { text: `cold request ${index}` });
      await f.current().wait(new RegExp(`"messageId":"${sent.id}"`));
      const after = f.current().output().length;
      await f.clock("SIGWINCH");
      await f.current().wait(/"result":"http_rejected"/, after);
      assert.equal(f.requests.length, index + 1);
      // Actual ACK permits a fresh immediate wake, without inheriting the prior batch's backoff.
      assert.deepEqual((await f.api(identity).api("ack", { ids: [sent.id] })).body["acked"], [
        sent.id,
      ]);
    }
    assert.equal(
      f.rows("SELECT attemptedAt FROM wake_attempts").length,
      20,
      "transient rejections also consume allowance",
    );
    assert.ok(f.requests.some((request) => request.path === "/other"));
    const final = await f.peer.send(f.remoteId(0), { text: "quota-deferred payload" });
    await f.current().wait(new RegExp(`"messageId":"${final.id}"`));
    await f.clock("SIGWINCH");
    assert.equal(f.requests.length, 20);
    const reloaded = f.current().output().length;
    f.current().child.kill("SIGHUP");
    await f.current().wait(/"event":"allowlist_reloaded"/, reloaded);
    await f.clock("SIGALRM");
    assert.equal(f.requests.length, 20);
    const rotated = parseCredential(
      json(
        (
          await exec(
            process.execPath,
            [
              join(repo, "scripts/intercom-bridge-credentials.mjs"),
              "issue",
              join(f.root, "keys"),
              "bot-1",
              "--cwd",
              f.root,
            ],
            { env: f.env },
          )
        ).stdout,
      ),
    );
    const beforeRotation = f.current().output().length;
    f.current().child.kill("SIGHUP");
    await f.current().wait(/"event":"allowlist_reloaded"/, beforeRotation);
    const rotatedApi = await bridgeApi(f.current(), rotated);
    const rotatedId = text((await rotatedApi.api("register", {})).body["sessionId"]);
    const fresh = await f.peer.send(rotatedId, { text: "rotation does not buy more capacity" });
    await f.current().wait(new RegExp(`"messageId":"${fresh.id}"`));
    await f.clock("SIGWINCH");
    assert.equal(f.requests.length, 20);
    await f.restart();
    assert.equal(f.requests.length, 20);
    const after = f.current().output().length;
    await f.clock("SIGQUIT");
    await f.current().wait(/"result":"http_rejected"/, after);
    const otherAfter = f.current().output().length;
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"http_rejected"/, otherAfter);
    assert.equal(f.requests.length, 22, "two URLs recover automatically at the budget deadline");
    assert.ok(f.requests.some((request) => record(request.body)["message_id"] === final.id));
    assert.ok(f.requests.some((request) => record(request.body)["message_id"] === fresh.id));
  },
);

nodeTest(
  "healthy fsynced ACK and exact note prefixes suppress wake; explicit requests and retained fingerprints coalesce",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, 3);
    const messages = [
      "ACK: done",
      "DUP-ACK done",
      "FYI: info",
      "NOTE: " + "x".repeat(100000),
      "RECEIPT",
      "NOWAKE: later",
      "FYI: see https://example.com/status?view=1",
      "NOTE: optional foo?.bar",
      "**FYI:** bold decorated",
      "- **NOTE:** list decorated",
    ];
    const ids = [];
    for (const message of messages) {
      ids.push((await f.peer.send(f.remoteId(0), { text: message })).id);
    }
    const bracketedFyi = await f.peer.send(f.remoteId(0), {
      text: "[FYI] bracketed note",
    });
    const healthy = await f.peer.send(f.remoteId(0), {
      text: "Can you inspect healthy primary intake?",
    });
    await f.current().wait(new RegExp(`"messageId":"${healthy.id}"`));
    const intake = (await f.api(0).api("inbox")).body;
    const fd = openSync(join(f.root, "primary-intake.json"), "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(intake));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assert.deepEqual((await f.api(0).api("ack", { ids: [healthy.id] })).body["acked"], [
      healthy.id,
    ]);
    await f.clock("SIGWINCH");
    assert.equal(f.requests.length, 0);
    assert.equal(
      records((await f.api(0).api("inbox")).body["messages"]).length,
      11,
      "suppression preserves every unacknowledged payload",
    );
    const explicit = await f.peer.send(f.remoteId(0), {
      text: "ACK: please answer this request",
    });
    const joined = [];
    for (let index = 0; index < 32; index++) {
      joined.push((await f.peer.send(f.remoteId(2), { text: `same URL flood ${index}` })).id);
    }
    const [lastJoined] = joined.slice(-1);
    assert.ok(lastJoined !== undefined, "expected the last flood message id");
    await f.current().wait(new RegExp(`"messageId":"${lastJoined}"`));
    const after = f.current().output().length;
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"http_rejected"/, after);
    assert.equal(f.requests.length, 1, "all retained fingerprints on a URL form one cold batch");
    const [wakeRequest] = f.requests;
    assert.ok(wakeRequest !== undefined, "expected one cold wake request");
    assert.equal(record(wakeRequest.body)["message_id"], explicit.id);
    assert.equal(record(wakeRequest.body)["ask_id"], null);
    for (let index = 0; index < 32; index++) {
      joined.push((await f.peer.send(f.remoteId(2), { text: `after POST flood ${index}` })).id);
    }
    const [finalJoined] = joined.slice(-1);
    assert.ok(finalJoined !== undefined, "expected the final flood message id");
    await f.current().wait(new RegExp(`"messageId":"${finalJoined}"`));
    await f.clock("SIGWINCH");
    assert.equal(f.requests.length, 1, "new pending flood does not bypass cold batch backoff");
    assert.deepEqual(
      (await f.api(0).api("ack", { ids: [explicit.id, bracketedFyi.id] })).body["acked"],
      [explicit.id, bracketedFyi.id],
    );
    const [attemptRow] = f.rows("SELECT attemptedAt FROM wake_attempts");
    assert.ok(attemptRow !== undefined, "expected a wake attempt row");
    const attemptTime = attemptRow["attemptedAt"];
    assert.ok(typeof attemptTime === "number");
    await f.restart();
    assert.deepEqual(
      f.rows("SELECT due FROM wake_batches").map((row) => row["due"]),
      [attemptTime + 30000],
      "restart retains the exact original uncertainty deadline across all fingerprints",
    );
    assert.equal(
      f.requests.length,
      1,
      "empty first fingerprint cannot reset another fingerprint's persisted retry",
    );
    f.apis[0] = await bridgeApi(f.current(), f.credential(0));
    f.apis[2] = await bridgeApi(f.current(), f.credential(2));
    assert.deepEqual((await f.api(2).api("ack", { ids: joined })).body["acked"], joined);
    await f.clock("SIGUSR1");
    assert.equal(f.requests.length, 1, "real ACKs transfer durable intake and retire notification");
    const newMail = await f.peer.send(f.remoteId(0), {
      text: "ACKNOWLEDGE is not an exact ACK prefix",
    });
    await f.current().wait(new RegExp(`"messageId":"${newMail.id}"`));
    const newAfter = f.current().output().length;
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"http_rejected"/, newAfter);
    assert.equal(
      f.requests.length,
      2,
      "new work after actual ACK has no five-minute success delay",
    );
  },
);

nodeTest(
  "failed POST settlement recovers after ACK even with no remaining candidate",
  async (t) => {
    const f = await fixture(t);
    // At the wire boundary the pre-POST reservation is already durable; deny only its completion.
    f.server.once("request", () => chmodSync(f.quotaPath, 0o644));
    const sent = await f.peer.send(f.remoteId(0), {
      text: "actionable work ACKed after failed completion write",
    });
    await f.current().wait(new RegExp(`"messageId":"${sent.id}".*"result":"stored"`));
    const publicationDeadline = performance.now() + 5000;
    while (f.rows("SELECT due FROM wake_batches").length === 0) {
      assert.ok(performance.now() < publicationDeadline, "owner published the post-commit grace");
      await delay(5);
    }
    const after = f.current().output().length;
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"storage_unavailable"/, after);
    assert.equal(f.requests.length, 1);
    const [unsettledRow] = f.rows("SELECT settledAt FROM wake_attempts");
    assert.ok(unsettledRow !== undefined, "expected a wake attempt row");
    assert.equal(unsettledRow["settledAt"], null);
    chmodSync(f.quotaPath, 0o600);
    assert.deepEqual((await f.api(0).api("ack", { ids: [sent.id] })).body["acked"], [sent.id]);
    await f.clock("SIGALRM");
    assert.equal(
      f.rows("SELECT due FROM wake_batches").length,
      0,
      "real ACK retired the candidate",
    );
    const [settledRow] = f.rows("SELECT settledAt FROM wake_attempts");
    assert.ok(settledRow !== undefined, "expected a wake attempt row");
    assert.equal(
      typeof settledRow["settledAt"],
      "number",
      "empty reconciliation still retries the failed durable settlement",
    );
    assert.equal(f.requests.length, 1, "settlement repair never replays the consumed payload");
  },
);

nodeTest(
  "reservation survives crash before POST; permission and corrupt ledger fail closed",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    chmodSync(f.quotaPath, 0o644);
    const sent = await f.peer.send(f.remoteId(0), { text: "retained through storage failure" });
    await f.current().wait(new RegExp(`"messageId":"${sent.id}"`));
    const after = f.current().output().length;
    await f.clock("SIGWINCH");
    await f.current().wait(/"result":"storage_unavailable"/, after);
    assert.equal(f.requests.length, 0);
    chmodSync(f.quotaPath, 0o600);
    const locked = new DatabaseSync(f.quotaPath);
    try {
      locked.exec("BEGIN IMMEDIATE");
      const busyAfter = f.current().output().length;
      await f.clock("SIGALRM");
      await f.current().wait(/"result":"storage_unavailable"/, busyAfter);
      assert.equal(f.requests.length, 0, "SQLite reservation failure cannot dispatch HTTP");
      assert.equal(f.rows("SELECT attemptedAt FROM wake_attempts").length, 0);
    } finally {
      locked.exec("ROLLBACK");
      locked.close();
    }
    await f.restart({ PI_FIXTURE_CRASH_BEFORE_FETCH: "1" });
    const crashed = once(f.current().child, "close", { signal: t.signal });
    await f.clock("SIGUSR2");
    f.current().child.kill("SIGWINCH");
    await crashed;
    assert.equal(f.requests.length, 0, "crash injected at transport boundary before any HTTP POST");
    assert.equal(f.rows("SELECT attemptedAt FROM wake_attempts").length, 1);
    assert.equal(f.rows("SELECT due FROM wake_batches").length, 1);
    await f.restart();
    assert.equal(f.requests.length, 0, "no re-POST 15 seconds after cold restart");
    const recovered = f.current().output().length;
    await f.clock("SIGUSR2");
    await f.current().wait(/"result":"http_rejected"/, recovered);
    assert.equal(f.requests.length, 1);
    const [retainedRequest] = f.requests;
    assert.ok(retainedRequest !== undefined, "expected the retained wake request");
    assert.equal(record(retainedRequest.body)["message_id"], sent.id);
    await stop(f.current().child);
    writeFileSync(f.quotaPath, "corrupt quota ledger", { mode: 0o600 });
    await assert.rejects(f.restart(), /Exited before/);
    assert.equal(f.requests.length, 1, "corrupt ledger cannot grant a reset allowance");
  },
);
