import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { X509Certificate } from "node:crypto";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { exec, start, stop, parseCredential, bridgeApi } from "../support/intercom-bridge.ts";
import { assertDefined, json, readJson, record, records, text } from "../support/assertions.ts";
import {
  envelope,
  messages,
  firstMessage,
  repo,
  nextMessage,
} from "../support/intercom-bridge-integration.ts";

nodeTest(
  "persistent mailbox survives restart, lease, broker outage and bounded paging",
  { timeout: 60000 },
  async (t) => {
    const root = mkdtempSync("/tmp/pib-mailbox-");
    const previous = process.env["PI_CODING_AGENT_DIR"];
    const previousTmp = process.env["TMPDIR"];
    process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
    process.env["TMPDIR"] = root;
    const env = { ...process.env, HOME: root, TMP: root, TEMP: root };
    const peer = new IntercomClient();
    peer.on("error", () => {
      /* Broker outage is verified through mailbox reads below. */
    });
    let broker: ReturnType<typeof start> | undefined;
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
              ],
              { env },
            )
          ).stdout,
        ),
      );
      const configPath = join(root, "keys/config.json");
      const config = record(readJson(configPath));
      config["port"] = 0;
      config["stateDir"] = join(root, "mailbox");
      mkdirSync(text(config["stateDir"]), { mode: 0o700 });
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      broker = start("src/pi-intercom/broker/broker.ts", [], env);
      await broker.wait(/Intercom broker started/);
      await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" });
      bridge = start("src/pi-intercom/bridge.ts", ["--config", configPath], env);
      const first = await bridgeApi(bridge, credential);
      const remoteId = text((await first.api("register", {})).body["sessionId"]);
      const notice = await peer.send(remoteId, { text: "keep through cold restart" });
      const question = await peer.send(remoteId, { text: "saved obligation" });
      await bridge.wait(new RegExp(`"messageId":"${question.id}"`));
      const received = messages((await first.api("inbox")).body);
      assert.deepEqual(
        received.map((item) => item.message.id),
        [notice.id, question.id],
      );
      const exited = once(bridge.child, "close");
      bridge.child.kill("SIGKILL");
      await exited;
      bridge = start("test/fixtures/intercom-bridge-inbox.ts", ["--config", configPath], env);
      const restarted = await bridgeApi(bridge, credential);
      assert.deepEqual(messages((await restarted.api("inbox")).body), received);
      let api = restarted.api;
      const mailboxPath = join(
        text(config["stateDir"]),
        `${credential.fingerprint256.replaceAll(":", "").toUpperCase()}.sqlite`,
      );
      assert.equal(statSync(mailboxPath).mode & 0o777, 0o600);
      assert.equal(statSync(mailboxPath).uid, process.getuid?.());
      const cliEnv = {
        ...env,
        INTERCOM_BRIDGE_URL: restarted.url,
        INTERCOM_BRIDGE_CA: credential.ca,
        INTERCOM_BRIDGE_CERT: credential.cert,
        INTERCOM_BRIDGE_KEY: credential.key,
      };

      await t.test(
        "ACK transfers the complete envelope and tombstones it across sender reconnection",
        async () => {
          assert.deepEqual((await api("ack", { ids: [notice.id, question.id] })).body["acked"], [
            notice.id,
            question.id,
          ]);
          const [, saved] = received;
          assert.ok(saved !== undefined, "expected the saved-sender message");
          const senderId = saved.from.id;
          await peer.disconnect();
          const offline = await api("send", {
            to: senderId,
            replyTo: saved.message.id,
            message: "keep obligation",
          });
          assert.equal(offline.status, 404);
          assert.equal(record(offline.body["error"])["code"], "peer_offline");
          await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" }, senderId);
          const receiving = nextMessage(peer);
          assert.equal(
            (
              await api("send", {
                to: senderId,
                replyTo: saved.message.id,
                message: "saved sender answer",
              })
            ).body["accepted"],
            true,
          );
          const answer = await receiving;
          assert.equal(answer.message.content.text, "saved sender answer");
          assert.equal(answer.from.id, remoteId);
          assert.equal(messages((await api("inbox")).body).length, 0);
          await peer.send(remoteId, {
            text: "replay must not resurrect ACKed notice",
            messageId: notice.id,
          });
          await bridge?.wait(new RegExp(`"messageId":"${notice.id}".*"result":"duplicate"`));
          assert.equal(messages((await api("inbox")).body).length, 0);
          const receivingQuestion = nextMessage(peer);
          await api("send", {
            to: senderId,
            message: "persist the correlated answer",
            messageId: "durable-question",
            expectsReply: true,
          });
          const outgoing = await receivingQuestion;
          const reply = await peer.send(remoteId, {
            text: "durable outgoing answer",
          });
          await bridge?.wait(new RegExp(`"messageId":"${reply.id}"`));
          assert.equal(firstMessage((await api("inbox")).body).message.id, reply.id);
          await api("ack", { ids: [reply.id] });
          assert.equal(outgoing.message.id, "durable-question");
        },
      );

      await t.test(
        "inbox waits release after commit, respect cursors and never consume mail",
        async () => {
          assertDefined(bridge);
          const auditFrom = bridge.output().length;
          const started = Date.now();
          const empty = await api("inbox?waitMs=80");
          assert.equal(empty.status, 200);
          assert.deepEqual(messages(empty.body), []);
          assert.equal(empty.body["nextCursor"], "0");
          assert.ok(Date.now() - started >= 70, "an empty longpoll waits for its bounded timeout");

          let offset = bridge.output().length;
          const waiting = api("inbox?waitMs=10000", undefined, {
            signal: AbortSignal.timeout(3000),
          });
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          const passive = await peer.send(remoteId, {
            text: "FYI: release after durable admission",
          });
          const released = await waiting;
          assert.equal(released.status, 200);
          assert.deepEqual(
            messages(released.body).map((item) => item.message.id),
            [passive.id],
          );
          assert.equal(Object.hasOwn(firstMessage(released.body).message, "delivery"), false);
          await bridge.wait(
            new RegExp(`"requestId":"${text(released.body["requestId"])}".*"result":"ok"`),
            auditFrom,
          );
          const audit = bridge.output().slice(auditFrom);
          assert.ok(!audit.includes(text(empty.body["requestId"])));
          assert.doesNotMatch(audit, /"event":"inbox_wait"/);
          assert.match(audit, new RegExp(`"event":"received".*"messageId":"${passive.id}"`));
          const db = new DatabaseSync(mailboxPath);
          try {
            const row = db.prepare("SELECT envelope,acked FROM mailbox WHERE id=?").get(passive.id);
            assertDefined(row);
            assert.equal(row["acked"], 0);
            assert.equal(envelope(json(text(row["envelope"]))).message.id, passive.id);
          } finally {
            db.close();
          }
          const backlog = await api("inbox?waitMs=10000", undefined, {
            signal: AbortSignal.timeout(3000),
          });
          assert.deepEqual(backlog.body["messages"], released.body["messages"]);
          assert.equal(backlog.body["nextCursor"], released.body["nextCursor"]);
          assert.deepEqual(
            (await api("inbox?waitMs=0")).body["messages"],
            released.body["messages"],
          );
          const cliImmediate = json(
            (
              await exec(
                process.execPath,
                [join(repo, "scripts/intercom-remote.mjs"), "inbox", "--wait-ms=0"],
                { env: cliEnv },
              )
            ).stdout,
          );
          assert.deepEqual(cliImmediate["messages"], released.body["messages"]);
          await api("ack", { ids: [passive.id] });

          const ask = await peer.send(remoteId, { text: "retained ask" });
          await bridge.wait(new RegExp(`"messageId":"${ask.id}"`));
          const tail = text((await api("inbox")).body["nextCursor"]);
          assert.deepEqual((await api("ack", { ids: [ask.id] })).body["acked"], [ask.id]);
          offset = bridge.output().length;
          let settled = false;
          const next = api(`inbox?after=${tail}&waitMs=10000`, undefined, {
            signal: AbortSignal.timeout(3000),
          }).then((result) => {
            settled = true;
            return result;
          });
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          await peer.send(remoteId, {
            text: "duplicate retained ask must not cause a read spin",
            messageId: ask.id,
          });
          await bridge.wait(new RegExp(`"messageId":"${ask.id}".*"result":"duplicate"`), offset);
          await api("list"); // Owner processed the duplicate before this negative assertion.
          assert.equal(settled, false, "a retained ask before the cursor must not release a wait");
          const futureCursor = String(Number(tail) + 10);
          offset = bridge.output().length;
          const future = api(`inbox?after=${futureCursor}&waitMs=150`);
          await bridge.wait(new RegExp(`"event":"fixture_inbox".*"after":${futureCursor}`), offset);
          const activeNotice = await peer.send(remoteId, {
            text: "active cursor release",
          });
          const page = (await next).body;
          assert.deepEqual(
            messages(page).map((item) => item.message.id),
            [activeNotice.id],
          );
          const releasedNotice = firstMessage(page);
          assert.equal(releasedNotice.message.content.text, "active cursor release");
          assert.equal(Object.hasOwn(releasedNotice.message, "delivery"), false);
          const unmatched = (await future).body;
          assert.deepEqual(messages(unmatched), []);
          assert.equal(
            unmatched["nextCursor"],
            futureCursor,
            "notifications never advance a cursor",
          );

          offset = bridge.output().length;
          const cliWait = exec(
            process.execPath,
            [
              join(repo, "scripts/intercom-remote.mjs"),
              "inbox",
              "--after",
              text(page["nextCursor"]),
              "--wait-ms",
              "10000",
            ],
            { env: cliEnv },
          );
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          const cliNotice = await peer.send(remoteId, { text: "maintained CLI longpoll" });
          assert.deepEqual(
            messages(json((await cliWait).stdout)).map((item) => item.message.id),
            [cliNotice.id],
          );
          assert.deepEqual(
            (await api("ack", { ids: [activeNotice.id, cliNotice.id] })).body["acked"],
            [activeNotice.id, cliNotice.id],
          );
          const receiving = nextMessage(peer);
          await api("send", {
            to: peer.sessionId,
            replyTo: ask.id,
            message: "answer stored obligation",
          });
          assert.equal((await receiving).message.content.text, "answer stored obligation");
        },
      );

      await t.test(
        "cancelling inbox leaves correlated messages and native identity intact",
        async () => {
          assertDefined(bridge);
          const receiving = nextMessage(peer);
          const asking = await api("send", {
            to: peer.sessionId,
            message: "survive read cancellation",
            expectsReply: true,
          });
          assert.equal(asking.body["accepted"], true);
          const outgoing = await receiving;
          const cancelled = new AbortController();
          const offset = bridge.output().length;
          const waiting = api("inbox?waitMs=10000", undefined, { signal: cancelled.signal });
          const rejected = assert.rejects(waiting);
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          cancelled.abort();
          await rejected;
          await bridge.wait(/"event":"request".*"result":"client_aborted"/, offset);
          assert.ok(!bridge.output().slice(offset).includes('"event":"session_closed"'));
          assert.equal(
            (await peer.listSessions()).find((row) => row.id === remoteId)?.name,
            "grok-bot",
          );
          assert.equal(outgoing.message.content.text, "survive read cancellation");
          const reply = await peer.send(remoteId, {
            text: "ask remained live",
          });
          await bridge.wait(new RegExp(`"messageId":"${reply.id}"`));
          assert.equal(firstMessage((await api("inbox")).body).message.id, reply.id);
          assert.deepEqual((await api("ack", { ids: [reply.id] })).body["acked"], [reply.id]);
        },
      );

      await t.test(
        "inbox waits share the eight-request cap and release slots on cancellation",
        async () => {
          assertDefined(bridge);
          const offset = bridge.output().length;
          const controllers = Array.from({ length: 8 }, () => new AbortController());
          const pending = controllers.map((controller) =>
            assert.rejects(
              api("inbox?waitMs=10000", undefined, {
                signal: controller.signal,
              }),
            ),
          );
          await bridge.wait(/(?:[\s\S]*?"event":"fixture_inbox"){8}/, offset);
          const excess = await api("inbox");
          assert.equal(excess.status, 429);
          assert.equal(record(excess.body["error"])["code"], "too_many_requests");
          for (const controller of controllers) {
            controller.abort();
          }
          await Promise.all(pending);
          await bridge.wait(
            /(?:[\s\S]*?"event":"request"[^\n]*"result":"client_aborted"){8}/,
            offset,
          );
          assert.equal((await api("register", {})).body["sessionId"], remoteId);
          assert.ok(!bridge.output().slice(offset).includes('"event":"session_closed"'));
        },
      );

      await t.test(
        "intake exceeds old count/byte caps with stable bounded pages and deduplication",
        async () => {
          const expected: string[] = [];
          for (let index = 0; index < 300; index++) {
            // Ordered broker publications exercise the actual bridge inbox.
            expected.push((await peer.send(remoteId, { text: `durable notice ${index}` })).id);
          }
          for (let index = 0; index < 6; index++) {
            // Exceed the former 4 MiB total without exceeding a broker frame.
            const sent = await peer.send(remoteId, { text: `${index}:${"x".repeat(850000)}` });
            expected.push(sent.id);
          }
          await bridge?.wait(new RegExp(`"messageId":"${text(expected.at(-1))}"`));
          const firstPage = (await api("inbox")).body;
          assert.equal(messages(firstPage).length, 256);
          assert.equal(firstPage["hasMore"], true);
          assert.equal(firstPage["overflow"], false);
          assert.equal(firstPage["lostMessages"], 0);
          assert.deepEqual((await api("inbox")).body["messages"], firstPage["messages"]);
          await peer.send(remoteId, {
            text: "duplicate must not replace original",
            messageId: expected[0],
          });
          const [expectedDuplicate] = expected;
          assert.ok(expectedDuplicate !== undefined, "expected the duplicate message id");
          await bridge?.wait(
            new RegExp(`"messageId":"${expectedDuplicate}".*"result":"duplicate"`),
          );
          assert.equal(
            firstMessage((await api("inbox?limit=1")).body).message.content.text,
            "durable notice 0",
          );
          const observed: string[] = [];
          let after = "0";
          let more = true;
          while (more) {
            // Cursor pages are the public interface; never hydrate the whole mailbox.
            const page = (await api(`inbox?after=${after}&limit=256`)).body;
            const items = messages(page);
            assert.ok(items.length <= 256);
            assert.ok(Buffer.byteLength(JSON.stringify(page["messages"])) <= 4 * 1024 * 1024 + 256);
            observed.push(...items.map((item) => item.message.id));
            after = text(page["nextCursor"]);
            more = page["hasMore"] === true;
          }
          assert.deepEqual(observed, expected);
          for (const query of [
            "limit=0",
            "limit=257",
            "after=-1",
            "after=9007199254740992",
            "after=01",
            "limit=1&limit=2",
            "unknown=1",
            ...["", "-1", "10001", "1.5", "1e3", "01", "+1", " 1", "Infinity"].map(
              (value) => `waitMs=${encodeURIComponent(value)}`,
            ),
            "waitMs=1&waitMs=2",
          ]) {
            // Each invalid request must reach the public parser and be rejected.
            assert.equal((await api(`inbox?${query}`)).status, 400);
          }
          const result = json(
            (
              await exec(
                process.execPath,
                [
                  join(repo, "scripts/intercom-remote.mjs"),
                  "inbox",
                  "--after",
                  text(firstPage["nextCursor"]),
                  "--limit",
                  "1",
                  "--wait-ms",
                  "10000",
                ],
                {
                  env: {
                    ...env,
                    INTERCOM_BRIDGE_URL: restarted.url,
                    INTERCOM_BRIDGE_CA: credential.ca,
                    INTERCOM_BRIDGE_CERT: credential.cert,
                    INTERCOM_BRIDGE_KEY: credential.key,
                  },
                },
              )
            ).stdout,
          );
          assert.equal(firstMessage(result).message.id, expected[256]);
          for (const value of ["", "-1", "10001", "1.5", "1e3", "01", "+1", " 1", "Infinity"]) {
            // Validation must fail before TLS/file loading, with the maintained CLI's argument exit.
            await assert.rejects(
              exec(process.execPath, [
                join(repo, "scripts/intercom-remote.mjs"),
                "inbox",
                `--wait-ms=${value}`,
              ]),
              (error: unknown) =>
                error instanceof Error &&
                record(error.cause)["code"] === 2 &&
                error.message.includes("--wait-ms must be 0..10000"),
            );
          }
          for (const args of [
            ["inbox", "--wait-ms=1", "--wait-ms=2"],
            ["list", "--wait-ms=0"],
          ]) {
            // Repeated and misplaced wait options cannot silently select a different operation.
            await assert.rejects(
              exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), ...args]),
              (error: unknown) => error instanceof Error && record(error.cause)["code"] === 2,
            );
          }
          const ackFirst = expected.slice(0, 256);
          assert.deepEqual((await api("ack", { ids: ackFirst })).body["acked"], ackFirst);
          assert.deepEqual(
            (await api("ack", { ids: expected.slice(256) })).body["acked"],
            expected.slice(256),
          );
          assert.equal(messages((await api("inbox")).body).length, 0);
          assert.equal(
            (await peer.listSessions()).find((row) => row.id === remoteId)?.status,
            "idle",
          );
        },
      );

      await t.test(
        "persistent presence stays connected without probes and restores after broker disconnect",
        async () => {
          assertDefined(bridge);
          await stop(bridge.child);
          bridge = start("test/fixtures/intercom-bridge-clock.ts", ["--config", configPath], env);
          api = (await bridgeApi(bridge, credential)).api;
          await api("register", {});
          const ordinary = await peer.send(remoteId, { text: "across lease and outage" });
          const obligation = await peer.send(remoteId, {
            text: "reply after reconnect",
          });
          await bridge.wait(new RegExp(`"messageId":"${obligation.id}"`));
          const beforeLease = messages((await api("inbox")).body);
          const offset = bridge.output().length;
          const advance = async (signal: NodeJS.Signals) => {
            assertDefined(bridge);
            const from = bridge.output().length;
            bridge.child.kill(signal);
            const output = await bridge.wait(/"event":"fixture_clock"/, from);
            const clock = output
              .slice(from)
              .trim()
              .split("\n")
              .map(json)
              .find((row) => row["event"] === "fixture_clock");
            assertDefined(clock);
            return [clock["clientSockets"], clock["lists"]];
          };
          const connected = await advance("SIGALRM");
          assert.equal(connected[1], 0, "presence never requests the peer list");
          bridge.child.kill("SIGHUP");
          await bridge.wait(/"event":"allowlist_reloaded"/, offset);
          assert.deepEqual(
            await advance("SIGALRM"),
            connected,
            "a healthy connection needs no broker socket probe",
          );
          assert.deepEqual(
            await advance("SIGUSR2"),
            connected,
            "persistent presence outlives the idle lease",
          );
          assert.ok(!bridge.output().slice(offset).includes('"event":"session_closed"'));
          for (let i = 0; i < 2; i++) {
            const timeout = await api("inbox?after=9007199254740991&waitMs=5");
            assert.equal(timeout.status, 200);
            assert.deepEqual(messages(timeout.body), []);
            assert.ok(!bridge.output().includes(text(timeout.body["requestId"])));
          }
          await advance("SIGQUIT");
          await bridge.wait(/"event":"inbox_wait_summary".*"count":2/, offset);
          assert.deepEqual(messages((await api("inbox")).body), beforeLease);
          await api("register", {});
          assert.equal(
            (await peer.listSessions()).find((row) => row.id === remoteId)?.status,
            "idle",
          );
          // Legacy remote helpers may still send optional expectsReply/replyTo on POST /v1/send;
          // the bridge accepts them without error and delivers a plain steering message.
          const incomingLegacy = nextMessage(peer);
          const legacySend = await api("send", {
            to: peer.sessionId,
            message: "legacy-grok-box-steer",
            expectsReply: true,
            replyTo: "legacy-ask-id",
          });
          assert.equal(legacySend.status, 200);
          const { message: deliveredLegacy } = await incomingLegacy;
          assert.equal(deliveredLegacy.content.text, "legacy-grok-box-steer");
          assert.equal(Object.hasOwn(deliveredLegacy, "delivery"), false);
          assert.equal((await api("inbox?after=9007199254740991&waitMs=5")).status, 200);
          const beforeDisconnect = bridge.output().length;
          assertDefined(broker);
          await stop(broker.child);
          await bridge.wait(/"result":"broker_disconnected"/, beforeDisconnect);
          assert.match(
            bridge.output().slice(beforeDisconnect),
            /"event":"inbox_wait_summary".*"count":1/,
          );
          assert.deepEqual(messages((await api("inbox")).body), beforeLease);
          assert.deepEqual(
            (await api("ack", { ids: [ordinary.id, obligation.id] })).body["acked"],
            [ordinary.id, obligation.id],
          );
          assert.deepEqual(
            messages((await api("inbox")).body).map((item) => item.message.id),
            [],
          );
          broker = start("src/pi-intercom/broker/broker.ts", [], env);
          await broker.wait(/Intercom broker started/);
          const [, leaseHolder] = beforeLease;
          assert.ok(leaseHolder !== undefined, "expected the saved-sender lease entry");
          await peer.connect(
            { name: "saved-sender", cwd: root, model: "fixture" },
            leaseHolder.from.id,
          );
          await advance("SIGWINCH");
          await bridge.wait(/"event":"registered"/, beforeDisconnect);
          const receiving = nextMessage(peer);
          assert.equal(
            (
              await api("send", {
                to: leaseHolder.from.id,
                replyTo: obligation.id,
                message: "obligation settled",
              })
            ).body["accepted"],
            true,
          );
          assert.equal((await receiving).message.content.text, "obligation settled");
        },
      );

      await t.test(
        "broker disconnect, revocation, invalid reload and shutdown settle admitted inbox waits",
        async () => {
          assertDefined(bridge);
          await stop(bridge.child);
          bridge = start("test/fixtures/intercom-bridge-inbox.ts", ["--config", configPath], env);
          api = (await bridgeApi(bridge, credential)).api;
          await api("register", {});
          let offset = bridge.output().length;
          const disconnected = api("inbox?after=9007199254740991&waitMs=10000");
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          assertDefined(broker);
          await stop(broker.child);
          const down = await disconnected;
          assert.equal(down.status, 503);
          assert.equal(record(down.body["error"])["code"], "broker_disconnected");
          await bridge.wait(/"event":"session_closed".*"result":"broker_disconnected"/, offset);
          broker = start("src/pi-intercom/broker/broker.ts", [], env);
          await broker.wait(/Intercom broker started/);
          await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" });
          await api("register", {});

          const clients = config["clients"];
          for (const mode of ["revoked", "invalid", "shutdown"]) {
            // Each transition owns a distinct pending HTTP request, observed after request-slot admission.
            offset = bridge.output().length;
            const pending = api("inbox?after=9007199254740991&waitMs=10000").catch(() => null);
            await bridge.wait(/"event":"fixture_inbox"/, offset);
            if (mode === "shutdown") {
              await stop(bridge.child);
              assert.equal(
                bridge.child.exitCode,
                0,
                "shutdown must finish without the SIGKILL guard",
              );
              assert.match(bridge.output().slice(offset), /"event":"shutdown","result":"closed"/);
              assert.equal(
                broker.child.exitCode,
                null,
                "helper shutdown never stops the shared broker",
              );
              assert.ok(
                // Observe the shared broker after helper shutdown before the next transition.
                (await peer.listSessions()).some((row) => row.id === peer.sessionId),
                "the independent peer remains usable after helper shutdown",
              );
            } else {
              config["clients"] = [];
              writeFileSync(
                configPath,
                mode === "invalid" ? '{"clients":' : JSON.stringify(config),
                { mode: 0o600 },
              );
              bridge.child.kill("SIGHUP");
              await bridge.wait(/"event":"allowlist_reloaded"/, offset);
              await assert.rejects(api("inbox"));
            }
            const result = await pending;
            assert.ok(result === null || result.body["ok"] === false, "no revoked data is exposed");
            if (mode !== "shutdown") {
              // The denied generation owns its socket until retirement, even after HTTP ends.
              await bridge.wait(/"event":"session_closed"/, offset);
            }
            config["clients"] = clients;
            writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
            if (mode === "shutdown") {
              bridge = start(
                "test/fixtures/intercom-bridge-inbox.ts",
                ["--config", configPath],
                env,
              );
              api = (await bridgeApi(bridge, credential)).api;
            } else {
              offset = bridge.output().length;
              bridge.child.kill("SIGHUP");
              await bridge.wait(/"event":"allowlist_reloaded"/, offset);
            }
            assert.equal((await api("register", {})).body["ok"], true);
          }
        },
      );

      await t.test(
        "certificate expiry settles an admitted inbox wait and retires its identity",
        async () => {
          assertDefined(bridge);
          const dir = join(root, "short-lived");
          mkdirSync(dir, { mode: 0o700 });
          writeFileSync(join(dir, "index"), "");
          writeFileSync(join(dir, "serial"), "0100\n");
          const caConfig = join(dir, "openssl.cnf");
          writeFileSync(
            caConfig,
            `[ca]\ndefault_ca=local\n[local]\ndatabase=${dir}/index\nserial=${dir}/serial\nnew_certs_dir=${dir}\ncertificate=${root}/keys/ca.crt\nprivate_key=${root}/keys/ca.key\ndefault_md=sha256\npolicy=names\nx509_extensions=client\n[names]\ncommonName=supplied\n[client]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n`,
            { mode: 0o600 },
          );
          const csr = join(dir, "client.csr");
          const cert = join(dir, "client.crt");
          await exec("openssl", [
            "req",
            "-new",
            "-key",
            credential.key,
            "-subj",
            "/CN=short-lived",
            "-out",
            csr,
          ]);
          const date = (ms: number) =>
            new Date(ms).toISOString().replace(/[-:]/g, "").replace("T", "").slice(2, 14) + "Z";
          await exec("openssl", [
            "ca",
            "-batch",
            "-notext",
            "-config",
            caConfig,
            "-in",
            csr,
            "-out",
            cert,
            "-startdate",
            date(Date.now() - 1000),
            "-enddate",
            date(Date.now() + 5000),
          ]);
          const short = {
            ...credential,
            cert,
            fingerprint256: new X509Certificate(readFileSync(cert)).fingerprint256,
          };
          const clients = config["clients"];
          config["clients"] = [
            ...records(clients),
            { fingerprint256: short.fingerprint256, name: "short-lived", cwd: root },
          ];
          writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
          let offset = bridge.output().length;
          bridge.child.kill("SIGHUP");
          await bridge.wait(/"event":"allowlist_reloaded"/, offset);
          const shortApi = (await bridgeApi(bridge, short)).api;
          const shortId = text((await shortApi("register", {})).body["sessionId"]);
          offset = bridge.output().length;
          const pending = shortApi("inbox?waitMs=10000").catch(() => null);
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          const result = await pending;
          assert.ok(result === null || result.body["ok"] === false);
          await bridge.wait(
            /"event":"session_closed".*"name":"short-lived".*"result":"certificate_expired"/,
            offset,
          );
          await assert.rejects(shortApi("inbox"));
          assert.ok(!(await peer.listSessions()).some((row) => row.id === shortId));
          config["clients"] = clients;
          writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
          offset = bridge.output().length;
          bridge.child.kill("SIGHUP");
          await bridge.wait(/"event":"allowlist_reloaded"/, offset);
        },
      );

      await t.test(
        "storage admission failure is recorded durably without a false receipt",
        async () => {
          const db = new DatabaseSync(mailboxPath);
          try {
            db.exec(
              "CREATE TRIGGER reject_intake BEFORE INSERT ON mailbox BEGIN SELECT RAISE(FAIL, 'BODY_SENTINEL_NOT_FOR_LOGS'); END",
            );
            assertDefined(bridge);
            const offset = bridge.output().length;
            const waiting = api("inbox?waitMs=10000", undefined, {
              signal: AbortSignal.timeout(3000),
            });
            await bridge.wait(/"event":"fixture_inbox"/, offset);
            const rejected = await peer.send(remoteId, { text: "BODY_SENTINEL_NOT_FOR_LOGS" });
            await bridge.wait(
              new RegExp(`"messageId":"${rejected.id}".*"result":"storage_failed"`),
            );
            const failed = (await waiting).body;
            assert.equal(failed["overflow"], true);
            assert.equal(failed["storageError"], true);
            assert.equal(failed["lostMessages"], 1);
            assert.equal(messages(failed).length, 0);
            assert.deepEqual((await api("inbox")).body["messages"], failed["messages"]);
            assert.equal(
              (await peer.listSessions()).find((row) => row.id === remoteId)?.status,
              "degraded",
            );
            assert.ok(!bridge.output().includes("BODY_SENTINEL_NOT_FOR_LOGS"));
            const exitedAgain = once(bridge.child, "close");
            bridge.child.kill("SIGKILL");
            await exitedAgain;
            db.exec("DROP TRIGGER reject_intake");
            bridge = start("src/pi-intercom/bridge.ts", ["--config", configPath], env);
            api = (await bridgeApi(bridge, credential)).api;
            assert.equal((await api("inbox")).body["lostMessages"], 1);
          } finally {
            db.close();
          }
        },
      );

      await t.test("unsafe directory/database permissions and symlinks fail closed", async () => {
        assertDefined(bridge);
        await stop(bridge.child);
        const unsafe = async () => {
          const process = start("src/pi-intercom/bridge.ts", ["--config", configPath], env);
          try {
            const client = await bridgeApi(process, credential);
            const rejected = await client.api("inbox");
            assert.equal(rejected.body["ok"], false);
            assert.equal(rejected.status, 507);
            assert.equal(record(rejected.body["error"])["code"], "mailbox_storage_failed");
          } finally {
            await stop(process.child);
          }
        };
        chmodSync(mailboxPath, 0o644);
        await unsafe();
        chmodSync(mailboxPath, 0o600);
        renameSync(mailboxPath, `${mailboxPath}.saved`);
        symlinkSync(`${mailboxPath}.saved`, mailboxPath);
        await unsafe();
        unlinkSync(mailboxPath);
        renameSync(`${mailboxPath}.saved`, mailboxPath);
        const link = join(root, "state-link");
        symlinkSync(text(config["stateDir"]), link);
        const publicDir = join(root, "public");
        mkdirSync(publicDir, { mode: 0o755 });
        chmodSync(publicDir, 0o755);
        for (const dir of [link, publicDir]) {
          config["stateDir"] = dir;
          writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
          // Neither a symlink nor a nonprivate directory may be accepted.
          await assert.rejects(
            exec(
              process.execPath,
              [join(repo, "src/pi-intercom/bridge.ts"), "--config", configPath],
              { env },
            ),
          );
        }
      });
    } finally {
      if (bridge) {
        await stop(bridge.child);
      }
      await peer.disconnect();
      if (broker) {
        await stop(broker.child);
      }
      if (previous === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = previous;
      }
      if (previousTmp === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = previousTmp;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "durable ACK groups retire wake intents and payloads atomically and keep replay tombstones",
  async () => {
    const root = mkdtempSync("/tmp/pib-wake-");
    const module = join(repo, "src/pi-intercom/bridge-mailbox.ts");
    const run = async (script: string) =>
      json(
        (
          await exec(process.execPath, [
            "--input-type=module",
            "-e",
            `
      import { Mailbox } from ${JSON.stringify(module)};
      import { DatabaseSync } from "node:sqlite";
      const mailbox = new Mailbox(${JSON.stringify(root)}, ${JSON.stringify("A".repeat(64))}, true);
      ${script}
      mailbox.close();
    `,
          ])
        ).stdout,
      );
    try {
      // An inherited mailbox can require ask on every insert without providing a default.
      const dbPath = join(root, `${"A".repeat(64)}.sqlite`);
      const inherited = new DatabaseSync(dbPath);
      try {
        inherited.exec(`
          CREATE TABLE mailbox(
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            envelope TEXT,
            bytes INTEGER NOT NULL,
            receivedAt INTEGER NOT NULL,
            acked INTEGER NOT NULL DEFAULT 0,
            ask INTEGER NOT NULL,
            notified INTEGER NOT NULL DEFAULT 1
          );
        `);
      } finally {
        inherited.close();
      }
      chmodSync(dbPath, 0o600);
      const first = await run(`
      const from = {id:"saved-sender",cwd:"/fixture",model:"fixture"};
      mailbox.add({from,message:{id:"notice",timestamp:1,content:{text:"notice payload"}}});
      mailbox.add({from,message:{id:"second",timestamp:2,content:{text:"second payload"}}});
      const ack = mailbox.ack(["notice","second"]);
      console.log(JSON.stringify({ack,inbox:mailbox.page(0,256),wake:mailbox.pendingNotifications()}));
    `);
      assert.deepEqual(record(first["ack"])["acked"], ["notice", "second"]);
      assert.deepEqual(messages(record(first["inbox"])), []);
      assert.deepEqual(record(first["wake"])["messages"], []);
      const second = await run(`
      const restored = mailbox.pendingNotifications();
      mailbox.retireNotification("notice");
      mailbox.retireNotification("second");
      const from = {id:"saved-sender",cwd:"/fixture",model:"fixture"};
      const replay = mailbox.add({from,message:{id:"notice",timestamp:3,content:{text:"do not resurrect"}}});
      mailbox.add({from,message:{id:"notify-first",timestamp:4,content:{text:"reverse order"}}});
      mailbox.rejectUnclassified("notify-first");
      mailbox.retireNotification("notify-first");
      mailbox.rearmNotifications();
      const stillUnread = mailbox.page(0,256);
      const rearmed = mailbox.pendingNotifications();
      mailbox.ack(["notify-first"]);
      mailbox.add({from,message:{id:"ack-first",timestamp:5,content:{text:"retained legacy intent"}}});
      // Legacy storage can retain notification intent after the payload was ACKed.
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      try {
        db.prepare("UPDATE mailbox SET acked=1 WHERE id=?").run("ack-first");
      } finally {
        db.close();
      }
      const retained = mailbox.pendingNotifications();
      mailbox.retireNotification("ack-first");
      const retainedReplay = mailbox.add({from,message:{id:"ack-first",timestamp:6,content:{text:"do not resurrect"}}});
      console.log(JSON.stringify({restored,replay,stillUnread,rearmed,retained,retainedReplay,inbox:mailbox.page(0,256),wake:mailbox.pendingNotifications()}));
    `);
      assert.deepEqual(record(second["restored"]), record(first["wake"]));
      assert.equal(second["replay"], "duplicate");
      assert.deepEqual(
        messages(record(second["stillUnread"])).map((item) => item.message.id),
        ["notify-first"],
      );
      assert.deepEqual(
        record(second["rearmed"])["messages"],
        [],
        "re-arm does not revive retired mail",
      );
      const retained = record(second["retained"])["messages"];
      assert.ok(Array.isArray(retained));
      assert.equal(retained.length, 1);
      assert.equal(record(retained[0])["acknowledged"], true);
      assert.equal(envelope(retained[0]).message.content.text, "retained legacy intent");
      assert.equal(second["retainedReplay"], "duplicate");
      assert.deepEqual(messages(record(second["inbox"])), []);
      assert.deepEqual(record(second["wake"])["messages"], []);
      const group = ["group-1", "group-2", "group-3"];
      const db = new DatabaseSync(dbPath);
      try {
        // A real SQLite failure on the middle ID's acked write, after earlier IDs were updated.
        db.exec(
          "CREATE TRIGGER reject_ack BEFORE UPDATE OF acked ON mailbox WHEN NEW.id='group-2' BEGIN SELECT RAISE(ABORT, 'injected ACK failure'); END",
        );
        const failed = await run(`
        const from = {id:"saved-sender",cwd:"/fixture",model:"fixture"};
        for (const id of ${JSON.stringify(group)}) mailbox.add({from,message:{id,timestamp:5,content:{text:id}}});
        let fault;
        try { mailbox.ack(${JSON.stringify(group)}); } catch (error) { fault = {status:error.status,code:error.code}; }
        console.log(JSON.stringify({fault}));
      `);
        assert.deepEqual(failed["fault"], { status: 507, code: "mailbox_storage_failed" });
        db.exec("DROP TRIGGER reject_ack");
      } finally {
        db.close();
      }
      const retried = await run(`
      const unread = mailbox.page(0,256);
      const wake = mailbox.pendingNotifications();
      console.log(JSON.stringify({unread,wake,ack:mailbox.ack(${JSON.stringify(group)})}));
    `);
      const ids = (page: unknown) => messages(record(page)).map((item) => item.message.id);
      assert.deepEqual(ids(retried["unread"]), group, "a failed ACK group transfers no payload");
      assert.deepEqual(ids(retried["wake"]), group, "a failed ACK group retires no wake intent");
      assert.deepEqual(record(retried["ack"])["acked"], group);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
