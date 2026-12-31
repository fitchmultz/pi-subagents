import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  truncateSync,
  watch,
} from "node:fs";
import { connect as connectTcp, type Socket } from "node:net";
import { join } from "node:path";
import { connect as connectTls, type ConnectionOptions } from "node:tls";
import { X509Certificate } from "node:crypto";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { hasErrorCode, errorMessage, type UnknownRecord } from "../../src/shared/unknown.ts";
import {
  exec,
  start,
  stop,
  parseCredential,
  bridgeApi,
  bridgeRequest,
  type Credential,
} from "../support/intercom-bridge.ts";
import {
  assertDefined,
  json,
  numberValue,
  readJson,
  record,
  records,
  text,
} from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  envelope,
  messages,
  firstMessage,
  repo,
  nextMessage,
} from "../support/intercom-bridge-integration.ts";

/** Resolves with the client's local port once its connection to the bridge has closed. */
function closedFrom(socket: Socket): Promise<number> {
  return new Promise((resolveClosed, reject) => {
    let localPort: number | undefined;
    socket.once("connect", () => {
      localPort = socket.localPort;
    });
    socket.on("error", () => {
      /* The bridge refusing the connection is the expected outcome. */
    });
    socket.once("close", () => {
      if (localPort === undefined) {
        reject(new Error("The connection never opened."));
      } else {
        resolveClosed(localPort);
      }
    });
  });
}

nodeTest(
  "real mTLS bridge admits only messaging, preserves peer identity and cancels waits",
  { timeout: 90000 },
  async (t) => {
    const root = mkdtempSync("/tmp/pib-");
    const previous = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
    const env = { ...process.env, HOME: root, TMPDIR: root, TMP: root, TEMP: root };
    // Keep this process's socket discovery consistent with its isolated broker.
    const previousTmp = process.env["TMPDIR"];
    process.env["TMPDIR"] = root;
    const credentials = join(root, "credentials");
    const project = join(root, "future-project");
    const intercomDir = join(root, "agent", "intercom");
    mkdirSync(intercomDir, { recursive: true });
    writeFileSync(join(intercomDir, "config.json"), JSON.stringify({ listTimeoutMs: 750 }));
    const tools = join(repo, "scripts/intercom-bridge-credentials.mjs");
    const runTool = async (...args: readonly string[]) =>
      json((await exec(process.execPath, [tools, ...args], { env })).stdout);
    let broker: ReturnType<typeof start> | undefined;
    let bridge: ReturnType<typeof start> | undefined;
    const clients: IntercomClient[] = [];
    const agent = async (name: string) => {
      const client = new IntercomClient();
      client.on("error", () => {
        /* Broker outage is asserted through the bridge API below. */
      });
      clients.push(client);
      await client.connect({
        name,
        cwd: root,
        model: "fixture",
        status: "idle",
      });
      return client;
    };
    try {
      const credential = parseCredential(
        await runTool(
          "init",
          credentials,
          "grok-bot",
          "--cwd",
          project,
          "--port",
          "0",
          "--days",
          "3650",
        ),
      );
      const unpinned = parseCredential(await runTool("issue", credentials, "unapproved"));
      const configPath = join(credentials, "config.json");
      const config = record(readJson(configPath));
      config["clients"] = records(config["clients"]).filter(
        (client) => client["name"] === "grok-bot",
      );
      const [grokClient] = records(config["clients"]);
      assert.ok(grokClient !== undefined, "expected the grok-bot client");
      grokClient["launch"] = {
        packageRoot: "/retired/pi",
        workspaceRoots: ["/retired/project"],
        context: "LEGACY_LAUNCH_SENTINEL_NOT_FOR_LOGS",
      };
      assert.equal(config["port"], 0, "each bridge can choose its own loopback port");
      assert.ok(
        Date.parse(new X509Certificate(readFileSync(credential.cert)).validTo) - Date.now() >
          9 * 365 * 24 * 60 * 60 * 1000,
        "explicit unattended credentials can remain valid for ten years",
      );
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      await t.test("failed broker disconnect blocks a replacement bridge session", async () => {
        const client = new URL("../../src/pi-intercom/broker/client.ts", import.meta.url);
        const preload = join(root, "failed-disconnect.mjs");
        writeFileSync(
          preload,
          `import { IntercomClient } from ${JSON.stringify(client.href)};
          const disconnect = IntercomClient.prototype.disconnect;
          IntercomClient.prototype.disconnect = async function () {
            await disconnect.call(this);
            throw new Error("disconnect failed");
          };`,
        );
        const isolated = start("src/pi-intercom/bridge.ts", ["--config", configPath], {
          ...env,
          NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} --import=${preload}`,
        });
        try {
          const { api } = await bridgeApi(isolated, credential);
          // No broker yet. The failed connection closes this generation.
          assert.equal(record((await api("list")).body["error"])["code"], "broker_unavailable");
          await isolated.wait(/"event":"session_cleanup".*"result":"failed"/);
          for (const action of ["list", "inbox"]) {
            const retry = await api(action);
            assert.equal(retry.status, 503);
            assert.equal(record(retry.body["error"])["code"], "session_cleanup_failed");
          }
        } finally {
          await stop(isolated.child);
        }
      });
      broker = start("src/pi-intercom/broker/broker.ts", [], env);
      await broker.wait(/Intercom broker started/);
      const peer = await agent("known-peer");
      const intruder = await agent("wrong-replier");
      bridge = start("test/fixtures/intercom-bridge-inbox.ts", ["--config", configPath], env);
      const activeBridge = bridge;
      const activeBroker = broker;
      const { url, api, host } = await bridgeApi(activeBridge, credential);
      assert.equal(host, "127.0.0.1");
      assert.doesNotMatch(activeBridge.output(), /deprecated_config_field/);
      assert.ok(!activeBridge.output().includes("LEGACY_LAUNCH_SENTINEL_NOT_FOR_LOGS"));

      await t.test("mutual authentication, least privilege and real remote CLI", async (http) => {
        const invalidConfig = join(root, "invalid-config.json");
        writeFileSync(invalidConfig, JSON.stringify({ ...config, unknownPolicy: true }), {
          mode: 0o600,
        });
        await assert.rejects(
          exec(
            process.execPath,
            [join(repo, "src/pi-intercom/bridge.ts"), "--config", invalidConfig],
            {
              env,
            },
          ),
          /Unknown field "unknownPolicy"/,
        );
        await assert.rejects(api("list", undefined, { cert: undefined, key: undefined }));
        await assert.rejects(
          api("list", undefined, {
            cert: readFileSync(unpinned.cert),
            key: readFileSync(unpinned.key),
          }),
        );
        // Every refused client is attributed to its connection; a TCP probe that sends nothing
        // made no authentication attempt.
        const bridgePort = Number(new URL(url).port);
        const stranger = parseCredential(
          await runTool("init", join(root, "stranger-ca"), "stranger", "--cwd", project),
        );
        const tlsAttempt = (options: ConnectionOptions) =>
          closedFrom(
            connectTls({
              host: "127.0.0.1",
              port: bridgePort,
              ca: readFileSync(credential.ca),
              ...options,
            }),
          );
        const tcpAttempt = (bytes: Buffer) => {
          const socket = connectTcp(bridgePort, "127.0.0.1", () => {
            socket.end(bytes);
          });
          return closedFrom(socket);
        };
        const pin = (value: Credential) => value.fingerprint256.replaceAll(":", "").toUpperCase();
        const auditFrom = activeBridge.output().length;
        const expected = new Map<string, UnknownRecord>();
        const refused = async (attempt: Promise<number>, fields: UnknownRecord) => {
          const remote = `127.0.0.1:${await attempt}`;
          expected.set(remote, { event: "connection_rejected", remote, ...fields });
        };
        await refused(tlsAttempt({}), { result: "unauthorized", reason: "no_client_certificate" });
        await refused(
          tlsAttempt({ cert: readFileSync(unpinned.cert), key: readFileSync(unpinned.key) }),
          { fingerprint: pin(unpinned), result: "unauthorized", reason: "not_pinned" },
        );
        // The tool names every CA alike, so this is what a certificate from a replaced CA sees.
        // A certificate issued by OpenSSL 3 names its CA's key, which rules the bridge CA out as
        // the issuer; without that, OpenSSL tries the bridge CA and the signature check fails.
        const strangerCert = readFileSync(stranger.cert);
        const bridgeCaMatches = new X509Certificate(strangerCert).checkIssued(
          new X509Certificate(readFileSync(credential.ca)),
        );
        await refused(tlsAttempt({ cert: strangerCert, key: readFileSync(stranger.key) }), {
          fingerprint: pin(stranger),
          result: "unauthorized",
          reason: bridgeCaMatches ? "CERT_SIGNATURE_FAILURE" : "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        });
        await refused(tcpAttempt(Buffer.from("GET / HTTP/1.1\r\n\r\n")), {
          result: "tls_authentication_failed",
          reason: "ERR_SSL_HTTP_REQUEST",
        });
        // A TLS handshake record header, then a hang-up before the rest of the record.
        await refused(tcpAttempt(Buffer.from([0x16, 0x03, 0x01, 0x00, 0xff])), {
          result: "tls_authentication_failed",
          reason: "client_closed_during_handshake",
        });
        const probe = `127.0.0.1:${await tcpAttempt(Buffer.alloc(0))}`;
        // Every attempt, including the probe, closed before this request connected.
        const listed = await api("list");
        await activeBridge.wait(
          new RegExp(`"requestId":"${text(listed.body["requestId"])}"`),
          auditFrom,
        );
        const rejections = new Map<string, UnknownRecord>();
        for (const row of activeBridge.output().slice(auditFrom).trim().split("\n").map(json)) {
          if (row["event"] === "connection_rejected") {
            const { timestamp, ...fields } = row;
            assert.equal(typeof timestamp, "string");
            rejections.set(text(fields["remote"]), fields);
          }
        }
        assert.ok(!rejections.has(probe), "a probe that sent nothing is not a rejected client");
        assert.deepEqual(rejections, expected);
        const registered = await api("register", {});
        assert.equal(registered.body["name"], "grok-bot");
        const remoteId = text(registered.body["sessionId"]);
        const remotePeer = (await peer.listSessions()).find((row) => row.id === remoteId);
        assert.equal(remotePeer?.name, "grok-bot");
        assert.equal(remotePeer.cwd, project);
        assert.equal(statSync(getBrokerSocketPath()).mode & 0o777, 0o600);
        for (const retired of [
          "spawn",
          "resume",
          "control",
          "sessions",
          "transcript",
          "broadcast",
        ]) {
          // An ignored legacy policy must not re-enable any retired route.
          assert.equal((await api(retired, {})).status, 404);
        }
        for (const [action, body] of [
          ["register", { name: "spoofed" }],
          ["send", { to: peer.sessionId, message: "unsafe", type: "unregister" }],
          ["presence", {}],
          ["send", { to: peer.sessionId, message: "bad\u001bcontrol" }],
          ["ask", { to: peer.sessionId, message: "invalid passive ask", passive: true }],
          ["reply", { replyTo: "missing", message: "invalid passive reply", passive: true }],
        ] as const) {
          // Each rejection is acknowledged before the next security case is sent.
          const rejected = await api(action, body);
          assert.ok(rejected.status >= 400, JSON.stringify(rejected));
        }
        const labelDenied = await api("send", { to: "known-peer\u0007", message: "hello" });
        assert.equal(labelDenied.status, 400);
        assert.equal(record(labelDenied.body["error"])["code"], "invalid_input");
        const originDenied = await api("list", undefined, {
          headers: { Origin: "https://evil.example" },
        });
        assert.equal(originDenied.status, 403);
        const cliEnv = {
          ...env,
          INTERCOM_BRIDGE_URL: url,
          INTERCOM_BRIDGE_CA: credential.ca,
          INTERCOM_BRIDGE_CERT: credential.cert,
          INTERCOM_BRIDGE_KEY: credential.key,
        };
        await http.test(
          "last uses the authenticated main roster and returns a native page",
          async () => {
            const answer = "A😀BC";
            const peerId = text(peer.sessionId);
            peer.on("last_request", (request: ReturnType<typeof lastRequest>) => {
              const query = request.query;
              assert.ok(!("messageId" in query));
              const { entryId, offset, limit } = query;
              assert.equal(entryId, "native-entry");
              assert.equal(request.from.id, remoteId);
              assert.equal(offset, 1);
              assert.equal(limit, 2);
              peer.respondLast(request.requestId, {
                session: { id: peerId, cwd: root, model: "fixture", name: "known-peer" },
                entryId: "native-entry",
                text: answer.slice(1, 3),
                offset: 1,
                totalLength: 5,
                nextOffset: 3,
              });
            });
            const input = { to: " known-peer ", entryId: "native-entry", offset: 1, limit: 2 };
            const found = await api("last", input);
            assert.equal(found.status, 200);
            const page = ["session", "entryId", "text", "offset", "totalLength", "nextOffset"];
            assert.deepEqual(
              page.slice(1).map((key) => found.body[key]),
              ["native-entry", "😀", 1, 5, 3],
            );
            assert.equal(record(found.body["session"])["id"], peerId);
            const helper = json(
              (
                await exec(
                  process.execPath,
                  [
                    join(repo, "scripts/intercom-remote.mjs"),
                    "last",
                    "--to",
                    peerId,
                    "--entry-id",
                    "native-entry",
                    "--offset",
                    "1",
                    "--limit",
                    "2",
                  ],
                  { env: cliEnv },
                )
              ).stdout,
            );
            assert.deepEqual(
              page.map((key) => helper[key]),
              page.map((key) => found.body[key]),
            );
            for (const [to, status, code] of [
              [remoteId, 400, "self_target"],
              ["missing-target", 404, "peer_offline"],
            ] as const) {
              const failure = await api("last", { to });
              assert.equal(failure.status, status);
              assert.equal(record(failure.body["error"])["code"], code);
            }
            for (const extra of [
              { origin: "override" },
              { entryId: " " },
              { entryId: "x".repeat(513) },
              { offset: Number.MAX_SAFE_INTEGER + 1 },
              { limit: 16385 },
            ]) {
              assert.equal((await api("last", { ...input, ...extra })).status, 400);
            }
            peer.removeAllListeners("last_request");
            intruder.updatePresence({ name: "known-peer" });
            await intruder.listSessions();
            const ambiguous = await api("last", { to: "known-peer" });
            assert.equal(ambiguous.status, 409);
            assert.equal(record(ambiguous.body["error"])["code"], "ambiguous_target");
            intruder.updatePresence({ name: "wrong-replier" });
            await intruder.listSessions();

            let unanswered = 0;
            const hold = () => {
              unanswered++;
            };
            peer.on("last_request", hold);
            const forwarded = once(peer, "last_request");
            const abort = new AbortController();
            const beforeAbort = activeBridge.output().length;
            const closed = assert.rejects(api("last", input, { signal: abort.signal }));
            await forwarded;
            abort.abort();
            await closed;
            await activeBridge.wait(
              /"event":"request"[^\n]*"result":"client_aborted"/u,
              beforeAbort,
            );
            const timeout = await api("last", input);
            assert.equal(timeout.status, 504);
            assert.equal(record(timeout.body["error"])["code"], "list_timeout");
            assert.equal(unanswered, 2);

            const release = new AbortController();
            const backlog = Array.from({ length: 127 }, () =>
              intruder.last(peerId, input, release.signal).catch(() => undefined),
            );
            try {
              await waitFor(() => unanswered === 129, "127 forwarded reads occupying relay slots");
              for (let i = 0; i < 3; i++) {
                const controller = new AbortController();
                const abortAt = activeBridge.output().length;
                const observed = once(peer, "last_request", { signal: controller.signal });
                const request = api("last", input, { signal: controller.signal });
                try {
                  assert.equal(
                    await Promise.race([
                      observed.then(() => "forwarded"),
                      request.then(({ body }) => body["error"]),
                    ]),
                    "forwarded",
                    "each abandoned HTTP read frees its relay slot",
                  );
                } finally {
                  controller.abort();
                  await Promise.allSettled([observed, request]);
                }
                await activeBridge.wait(
                  /"event":"request"[^\n]*"result":"client_aborted"/u,
                  abortAt,
                );
              }
              assert.equal(unanswered, 132);
            } finally {
              release.abort();
              await Promise.all(backlog);
            }
            peer.off("last_request", hold);
            assert.equal((await api("register", {})).body["sessionId"], remoteId);
            assert.doesNotMatch(
              activeBridge.output().slice(beforeAbort),
              /"event":"session_closed"/u,
            );
          },
        );
        const result = json(
          (
            await exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), "list"], {
              env: cliEnv,
            })
          ).stdout,
        );
        assert.equal(result["ok"], true);
        assert.equal(
          records(result["sessions"]).find((row) => row["id"] === peer.sessionId)?.["name"],
          "known-peer",
        );
        assert.ok(
          records(result["sessions"]).every(
            (row) => row["topics"] === undefined && row["subscriptions"] === undefined,
          ),
        );
        const receiving = nextMessage(peer);
        const sent = await api("send", {
          to: text(peer.sessionId).slice(0, 8),
          message: "BODY_SENTINEL_NOT_FOR_LOGS",
        });
        assert.equal(sent.body["accepted"], true);
        const received = await receiving;
        assert.equal(received.from.id, remoteId);
        assert.equal(received.message.id, sent.body["id"]);
        assert.match(
          text(sent.body["id"]),
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.equal(Object.hasOwn(received.message, "delivery"), false);
        for (const passive of [false, true]) {
          const messageId = passive ? " exact HTTP passive ID " : "x".repeat(512);
          const incoming = nextMessage(peer);
          const receipt = await api("send", {
            to: peer.sessionId,
            message: `HTTP passive=${passive}`,
            passive,
            messageId,
          });
          assert.equal(receipt.body["accepted"], true);
          assert.equal(receipt.body["id"], messageId);
          const delivered = await incoming;
          assert.equal(delivered.message.id, messageId);
          assert.equal(Object.hasOwn(delivered.message, "delivery"), false);
          assert.equal(delivered.message.content.text, `HTTP passive=${passive}`);
        }
        for (const messageId of [undefined, " exact CLI passive ID ", "c".repeat(512)]) {
          const cliIncoming = nextMessage(peer);
          const output = await exec(
            process.execPath,
            [
              join(repo, "scripts/intercom-remote.mjs"),
              "send",
              ...(messageId === undefined ? [] : ["--id", messageId]),
              "--to",
              text(peer.sessionId),
              "--message",
              "CLI steer\nexact text",
            ],
            { env: cliEnv },
          );
          const cliReceipt = json(output.stdout);
          assert.equal(cliReceipt["accepted"], true);
          if (messageId === undefined) {
            assert.match(
              text(cliReceipt["id"]),
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            );
            assert.notEqual(cliReceipt["id"], sent.body["id"]);
          } else {
            assert.equal(cliReceipt["id"], messageId);
          }
          const cliMessage = await cliIncoming;
          assert.equal(cliMessage.message.id, cliReceipt["id"]);
          assert.equal(Object.hasOwn(cliMessage.message, "delivery"), false);
          assert.equal(cliMessage.message.content.text, "CLI steer\nexact text");
        }
        await assert.rejects(
          exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), "ask"], {
            env: cliEnv,
          }),
          /Choose an action/,
        );
        assert.equal((await api("send", { to: "offline-peer", message: "hello" })).status, 404);
      });

      await t.test("stable IDs reject invalid and non-send inputs before dispatch", async () => {
        const received: string[] = [];
        const observe = (...args: readonly unknown[]) => {
          received.push(envelope({ from: args[0], message: args[1] }).message.id);
        };
        peer.on("message", observe);
        try {
          const invalidIds = ["", " ", "x".repeat(513), "a\nb", "a\u0000b", "a\u007fb", "a\u009fb"];
          for (const messageId of [...invalidIds, null, true, 1, {}, []]) {
            const rejected = await api("send", {
              to: peer.sessionId,
              message: "invalid ID",
              messageId,
            });
            assert.equal(rejected.status, 400);
            assert.equal(record(rejected.body["error"])["code"], "invalid_input");
            assert.equal(record(rejected.body["error"])["message"], "Invalid message ID.");
          }
          for (const [action, body] of [["register", {}]] as const) {
            const rejected = await api(action, { ...body, messageId: "send-only" });
            assert.equal(rejected.status, 400);
            assert.equal(record(rejected.body["error"])["code"], "invalid_input");
            assert.equal(record(rejected.body["error"])["message"], 'Unknown field "messageId".');
          }
          for (const { args, reason } of [
            // NUL cannot occur in an OS argv; its public HTTP boundary is covered above.
            ...invalidIds
              .filter((id) => !id.includes("\u0000"))
              .map((id) => ({
                args: [
                  "send",
                  "--to",
                  text(peer.sessionId),
                  "--message",
                  "invalid ID",
                  `--id=${id}`,
                ],
                reason: "Invalid message ID.",
              })),
            {
              args: [
                "send",
                "--to",
                text(peer.sessionId),
                "--message",
                "duplicate ID",
                "--id=one",
                "--id=two",
              ],
              reason: "--id must not be repeated.",
            },
            ...["ask", "reply", "broadcast", "group-send", "list", "ack", "spawn"].map(
              (action) => ({
                args: [action, "--id=send-only"],
                reason: ["list", "ack"].includes(action)
                  ? "Unexpected arguments for this action."
                  : "Choose an action",
              }),
            ),
          ]) {
            // No TLS credentials: argument validation must happen before any transport setup.
            await assert.rejects(
              exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), ...args], {
                env: {},
              }),
              (error: unknown) =>
                error instanceof Error &&
                record(error.cause)["code"] === 2 &&
                error.message.includes('"code":"invalid_arguments"') &&
                error.message.includes(reason),
            );
          }
          const fence = nextMessage(peer);
          const sent = await api("send", { to: peer.sessionId, message: "ID rejection fence" });
          assert.equal(sent.body["accepted"], true);
          assert.equal((await fence).message.id, sent.body["id"]);
          assert.deepEqual(
            received,
            [sent.body["id"]],
            "rejected requests must publish no native message",
          );
        } finally {
          peer.off("message", observe);
        }
      });

      await t.test(
        "ordinary messages preserve correlation and authenticated sender metadata",
        async () => {
          const receiving = nextMessage(peer);
          const sent = await api("send", {
            to: "known-peer",
            message: "QUESTION_SENTINEL",
            messageId: "correlated-question",
            expectsReply: true,
          });
          assert.equal(sent.body["accepted"], true);
          const question = await receiving;
          assert.equal(question.message.id, "correlated-question");
          assert.equal(Object.hasOwn(question.message, "expectsReply"), false);
          const unrelated = await intruder.send(question.from.id, {
            text: "another sender",
          });
          const reply = await peer.send(question.from.id, {
            text: "correlated answer",
          });
          await activeBridge.wait(new RegExp(`"messageId":"${reply.id}"`));
          const page = messages((await api("inbox")).body);
          assert.deepEqual(
            page.map((item) => [item.from.id, item.message.id, item.message.content.text]),
            [
              [intruder.sessionId, unrelated.id, "another sender"],
              [peer.sessionId, reply.id, "correlated answer"],
            ],
          );
          assert.deepEqual(messages((await api("inbox")).body), page);
          assert.deepEqual((await api("ack", { ids: [unrelated.id, reply.id] })).body["acked"], [
            unrelated.id,
            reply.id,
          ]);
        },
      );

      await t.test(
        "bounded input and inbox report overflow without losing retained messages",
        async () => {
          const rejected = await api("send", { to: peer.sessionId, message: "x".repeat(65536) });
          assert.equal(rejected.status, 413);
          const remoteId = text((await api("register", {})).body["sessionId"]);
          const before = await api("inbox");
          let lastId = "";
          for (let index = messages(before.body).length; index <= 256; index++) {
            // Broker acknowledgements bound each publication and preserve inbox fill order.
            lastId = (await peer.send(remoteId, { text: `bounded notice ${index}` })).id;
          }
          await activeBridge.wait(new RegExp(`"messageId":"${lastId}"`));
          const full = await api("inbox");
          assert.equal(messages(full.body).length, 256);
          assert.equal(full.body["overflow"], true);
          assert.equal(full.body["lostMessages"], 1);
          assert.equal(
            (await peer.listSessions()).find((row) => row.id === remoteId)?.status,
            "degraded",
          );
          const offset = activeBridge.output().length;
          const waiting = api(
            `inbox?after=${text(full.body["nextCursor"])}&waitMs=10000`,
            undefined,
            {
              signal: AbortSignal.timeout(3000),
            },
          );
          await activeBridge.wait(/"event":"fixture_inbox"/, offset);
          const duplicateId = firstMessage(full.body).message.id;
          await peer.send(remoteId, {
            text: "volatile duplicate records a loss",
            messageId: duplicateId,
          });
          await activeBridge.wait(
            new RegExp(`"messageId":"${duplicateId}".*"result":"duplicate"`),
            offset,
          );
          const released = await waiting;
          assert.equal(released.status, 200);
          assert.deepEqual(messages(released.body), []);
          assert.equal(released.body["nextCursor"], full.body["nextCursor"]);
          assert.equal(
            released.body["lostMessages"],
            2,
            "a volatile duplicate releases the wait on its recorded loss",
          );
          assert.equal(released.body["overflow"], true);
          await api("ack", { ids: messages(full.body).map((item) => item.message.id) });
          assert.equal(messages((await api("inbox")).body).length, 0);
        },
      );

      await t.test(
        "cancelling admitted sends retires the generation and accounts for volatile mail",
        async () => {
          const remoteId = text((await api("register", {})).body["sessionId"]);
          const baseline = (await api("inbox")).body;
          const notice = await peer.send(remoteId, { text: "volatile cancellation obligation" });
          await activeBridge.wait(new RegExp(`"messageId":"${notice.id}"`));
          assert.deepEqual(
            messages((await api("inbox")).body).map((item) => item.message.id),
            [notice.id],
          );
          const cancelled = new AbortController();
          const offset = activeBridge.output().length;
          // Pause the real broker only after registration/intake. Sends now remain
          // admitted at its transport boundary instead of completing before abort.
          activeBroker.child.kill("SIGSTOP");
          try {
            const sending = Array.from({ length: 8 }, (_, index) =>
              assert.rejects(
                api(
                  "send",
                  {
                    to: peer.sessionId,
                    message: `cancel admitted send ${index}`,
                  },
                  { signal: cancelled.signal },
                ),
              ),
            );
            let capped = false;
            for (let attempt = 0; attempt < 100; attempt++) {
              // A read-only probe proves all eight mutation slots are admitted;
              // it cannot retire the generation itself.
              const probe = await api("inbox");
              if (probe.status === 429) {
                assert.equal(record(probe.body["error"])["code"], "too_many_requests");
                capped = true;
                break;
              }
              assert.equal(probe.status, 200);
            }
            assert.ok(capped, "observe admitted mutation slots before cancelling");
            cancelled.abort();
            await Promise.all(sending);
          } finally {
            cancelled.abort();
            activeBroker.child.kill("SIGCONT");
          }
          await activeBridge.wait(/"event":"session_closed".*"result":"client_aborted"/, offset);
          assert.equal(
            (await api("register", {})).body["sessionId"],
            remoteId,
            "certificate-bound peer ID survives generation retirement",
          );
          const recovered = (await api("inbox")).body;
          assert.deepEqual(messages(recovered), []);
          assert.equal(recovered["lostMessages"], Number(baseline["lostMessages"]) + 1);
          assert.equal(
            recovered["overflow"],
            true,
            "discarded volatile mail remains visible as loss",
          );
        },
      );

      await t.test("an unanswered broker session list returns the list deadline", async () => {
        activeBroker.child.kill("SIGSTOP");
        try {
          const started = performance.now();
          const late = await api("list");
          assert.equal(late.status, 504);
          assert.equal(record(late.body["error"])["code"], "list_timeout");
          assert.ok(performance.now() - started < 4000, "bridge uses the configured 750ms timeout");
        } finally {
          activeBroker.child.kill("SIGCONT");
        }
        assert.equal((await api("list")).body["ok"], true);
      });

      await t.test("broker outage does not hang or replace the broker", async () => {
        await stop(activeBroker.child);
        const down = await api("list");
        assert.equal(down.status, 503);
        assert.equal(record(down.body["error"])["code"], "broker_unavailable");
        broker = start("src/pi-intercom/broker/broker.ts", [], env);
        await broker.wait(/Intercom broker started/);
        await peer.connect({ name: "known-peer", cwd: root, model: "fixture", status: "idle" });
        assert.equal((await api("list")).body["ok"], true);
      });

      await t.test(
        "credential rotation and revoke cancel admitted inbox waits and deny the old certificate",
        async () => {
          const waitingAt = activeBridge.output().length;
          const asking = api("inbox?waitMs=10000").catch((error: unknown) => ({
            transport: error,
          }));
          await activeBridge.wait(/"event":"fixture_inbox"/, waitingAt);
          const rotated = parseCredential(await runTool("issue", credentials, "grok-bot"));
          activeBridge.child.kill("SIGHUP");
          await activeBridge.wait(/"event":"allowlist_reloaded"/);
          await asking; // Revocation may terminate TLS before an HTTP error can be read.
          await assert.rejects(api("list"));
          const newTls = { cert: readFileSync(rotated.cert), key: readFileSync(rotated.key) };
          assert.equal((await api("register", {}, newTls)).body["name"], "grok-bot");
          await runTool("revoke", credentials, "grok-bot");
          activeBridge.child.kill("SIGHUP");
          // Use an actual new request as the authorization barrier, not a sleep.
          await activeBridge.wait(/"clients":0/);
          await assert.rejects(api("list", undefined, newTls));
          const rows = await peer.listSessions();
          assert.ok(!rows.some((row) => row.name === "grok-bot"));
          const renewed = parseCredential(await runTool("issue", credentials, "grok-bot"));
          let offset = activeBridge.output().length;
          activeBridge.child.kill("SIGHUP");
          await activeBridge.wait(/"event":"allowlist_reloaded"/, offset);
          const renewedTls = { cert: readFileSync(renewed.cert), key: readFileSync(renewed.key) };
          assert.equal((await api("register", {}, renewedTls)).body["ok"], true);
          writeFileSync(configPath, '{"clients":', { mode: 0o600 });
          offset = activeBridge.output().length;
          activeBridge.child.kill("SIGHUP");
          await activeBridge.wait(/"result":"failed_closed"/, offset);
          await assert.rejects(api("list", undefined, renewedTls));
          assert.ok(!activeBridge.output().includes("BODY_SENTINEL_NOT_FOR_LOGS"));
          assert.ok(!activeBridge.output().includes("QUESTION_SENTINEL"));
          for (const line of activeBridge.output().trim().split("\n")) {
            assert.doesNotThrow(() => JSON.parse(line));
          }
        },
      );
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
      if (bridge) {
        await stop(bridge.child);
      }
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
