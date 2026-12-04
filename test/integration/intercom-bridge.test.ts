import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  truncateSync,
  watch,
} from "node:fs";
import { connect as connectTcp, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { connect as connectTls, type ConnectionOptions } from "node:tls";
import { DatabaseSync } from "node:sqlite";
import { X509Certificate } from "node:crypto";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { normalizeMessage, normalizeSessionInfo } from "../../src/pi-intercom/types.ts";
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

function envelope(value: unknown) {
  const input = record(value);
  const from = normalizeSessionInfo(input.from);
  const message = normalizeMessage(input.message);
  assert.ok(from, "Expected broker sender metadata");
  assert.ok(message, "Expected broker message");
  return { from, message };
}
function messages(body: UnknownRecord) {
  return records(body.messages).map(envelope);
}
function firstMessage(body: UnknownRecord) {
  const [first] = messages(body);
  assert.ok(first !== undefined, "expected one inbox message");
  return first;
}
const repo = resolve(import.meta.dirname, "../..");

nodeTest(
  "broker upgrade transfers parked mail and preserves a pending bridge inbox",
  { timeout: 20000 },
  async (t) => {
    const root = mkdtempSync("/tmp/pib-upgrade-");
    const env = { ...process.env };
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = async (...args: string[]) =>
      json((await exec(process.execPath, args, { env })).stdout);
    const entry = "src/pi-intercom/broker/broker.ts";
    const manifest = record(readJson(join(repo, "package.json")));
    const version = text(manifest.version);
    assert.deepEqual(await run(entry, "--upgrade"), { status: "not-running", version });
    const keys = join(root, "keys");
    const credential = parseCredential(
      await run(
        join(repo, "scripts/intercom-bridge-credentials.mjs"),
        "init",
        keys,
        "--port",
        "0",
        "--cwd",
        root,
      ),
    );
    const staged = join(root, "package");
    cpSync(join(repo, "src"), join(staged, "src"), { recursive: true });
    writeFileSync(
      join(staged, "package.json"),
      JSON.stringify({ ...manifest, version: "0.52.80" }),
    );
    symlinkSync(join(repo, "node_modules"), join(staged, "node_modules"));
    const old = spawn(process.execPath, [join(staged, entry)], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(old, "exit");
    t.after(async () => {
      await stop(old);
    });
    await once(old.stdout, "data");
    const bridge = start(
      "test/fixtures/intercom-bridge-inbox.ts",
      ["--config", join(keys, "config.json")],
      env,
    );
    t.after(async () => {
      await stop(bridge.child);
    });
    const { api } = await bridgeApi(bridge, credential);
    const remoteId = text((await api("register", {})).body.sessionId);
    const main = new IntercomClient();
    const child = new IntercomClient();
    t.after(async () => {
      await Promise.all([main.disconnect(), child.disconnect()]);
    });
    const registration = { cwd: root, model: "fixture", rootSessionId: "main-upgrade" };
    const childRegistration = { ...registration, parentSessionId: "main-upgrade" };
    await main.connect(registration, "main-upgrade");
    assert.equal(main.brokerVersion, "0.52.80");
    // A custom launcher attaches to the old broker without initiating the rollout.
    const agy = new AgyPeer(
      "conv-upgrade",
      { ...loadConfig(), brokerCommand: "node" },
      { cwd: root },
    );
    t.after(() => agy.close());
    await agy.ensureConnected();
    await child.connect(childRegistration, "child-upgrade");
    assert.equal(await child.park(), true);
    await child.disconnect();
    const retained = await main.send("child-upgrade", { text: "resume after upgrade" });
    assert.equal(retained.queued, true);
    // The aggregate cannot fit in a single handoff frame.
    const large = "q".repeat(570000);
    const queued = [];
    for (let i = 0; i < 2; i++) {
      const result = await main.send("child-upgrade", { text: large });
      assert.equal(result.queued, true);
      queued.push(result.id);
    }
    const inbox = api("inbox?waitMs=5000");
    await bridge.wait(/"event":"fixture_inbox"/);
    const reconnect = once(main, "reconnect");
    const disconnected = once(main, "disconnected");
    const restored = (async () => {
      await reconnect;
      const since = performance.now();
      await disconnected;
      const owed = once(main, "wake");
      await main.connect(registration, "main-upgrade");
      assert.equal(main.brokerVersion, version);
      assert.deepEqual(await owed, ["child-upgrade"]);
      await waitFor(
        async () => (await main.listSessions()).some((row) => row.id === agy.peerId),
        "Antigravity automatic re-registration",
        250,
      );
      assert.ok(performance.now() - since < 250, "re-register without the crash backoff");
    })();
    const [receipt] = await Promise.all([run(entry, "--upgrade"), restored]);
    assert.deepEqual(await exited, [0, null]);
    const pid = numberValue(receipt.pid);
    t.after(() => {
      process.kill(pid, "SIGTERM");
    });
    assert.deepEqual(receipt, { status: "upgraded", previousVersion: "0.52.80", version, pid });
    const pidPath = join(text(env.PI_INTERCOM_RUNTIME_DIR), "broker.pid");
    assert.equal(Number.parseInt(readFileSync(pidPath, "utf8"), 10), pid);
    for (const endpoint of [pidPath, getBrokerSocketPath()]) {
      assert.equal(statSync(endpoint).mode & 0o777, 0o600);
    }
    const current = { status: "up-to-date", previousVersion: version, version, pid };
    assert.deepEqual(await run(entry, "--upgrade"), current);
    assert.deepEqual(await run(join(staged, entry), "--upgrade"), current);
    assert.equal(main.sessionId, "main-upgrade");
    const list = await api("list");
    assert.equal(list.status, 200);
    assert.ok(records(list.body.sessions).some((session) => session.id === "main-upgrade"));
    const sent = await main.send(remoteId, { text: "new broker to same inbox" });
    const delivered = await inbox;
    assert.equal(delivered.status, 200);
    assert.equal(firstMessage(delivered.body).message.id, sent.id);
    const reply = nextMessage(main);
    assert.equal(
      (await api("send", { to: "main-upgrade", message: "still connected" })).status,
      200,
    );
    assert.equal((await reply).from.id, remoteId);
    assert.doesNotMatch(bridge.output(), /"event":"session_closed"/);
    const resumed: string[] = [];
    child.on("message", (from: unknown, message: unknown) =>
      resumed.push(envelope({ from, message }).message.id),
    );
    await child.connect(childRegistration, "child-upgrade");
    assert.equal(child.sessionId, "child-upgrade");
    await child.listSessions(); // All retained deliveries precede this reply.
    assert.deepEqual(resumed, [retained.id, ...queued]);
  },
);

for (const phase of ["registering", "registered"] as const) {
  nodeTest(
    `bridge follows a handoff while ${phase} and joins the retiring transport`,
    { timeout: 12000 },
    async (t) => {
      const path = getBrokerSocketPath();
      const standby = join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "standby");
      const successor = start("src/pi-intercom/broker/broker.ts", [], process.env);
      t.after(() => stop(successor.child));
      await successor.wait(/broker started/);
      const observer = new IntercomClient();
      await observer.connect({ cwd: repo, model: "observer" });
      t.after(() => observer.disconnect());
      renameSync(path, standby);
      const first = Promise.withResolvers<Socket>();
      let redirects = 0;
      const old = createServer({ allowHalfOpen: true }, (socket) => {
        first.resolve(socket);
        socket.on(
          "data",
          createMessageReader(
            (value) => {
              const request = record(value);
              if (request.type === "register") {
                redirects++;
                if (phase === "registered" || redirects === 2) {
                  renameSync(standby, path);
                }
                socket.cork();
                if (phase === "registered") {
                  writeMessage(socket, { type: "registered", sessionId: request.requestedId });
                }
                writeMessage(socket, { type: "reconnect" });
                socket.uncork();
                if (phase === "registering") {
                  socket.end();
                }
              }
            },
            (err) => socket.destroy(err),
          ),
        );
      });
      old.listen(path);
      await once(old, "listening");
      t.after(() => old.close());
      let retired = false;
      const session = new Session(
        {
          allowed: () => true,
          losses: () => 0,
          lost: (_fp, count) => {
            assert.equal(count, 0);
          },
          retired: () => {
            retired = true;
          },
        },
        { name: "remote", fingerprint256: "ab".repeat(32), cwd: repo },
        Date.now() + 60000,
      );
      const closing = new Fault(503, "shutdown", "Bridge shutdown");
      t.after(async () => {
        session.close(closing);
        await session.settled();
      });
      const connected = session.connect();
      const oldSocket = await first.promise;
      const oldFin = once(oldSocket, "end");
      t.after(() => oldSocket.destroy());
      await connected;
      assert.equal(redirects, phase === "registering" ? 2 : 1);
      const id = `remote-${"ab".repeat(32)}`;
      assert.ok((await observer.listSessions()).some((peer) => peer.id === id));
      const removed = once(observer, "session_left");
      session.close(closing);
      assert.deepEqual(await removed, [id]);
      await oldFin;
      if (phase === "registered") {
        assert.equal(retired, false, "the successor closed, but the old broker still owes FIN");
      }
      oldSocket.end();
      assert.deepEqual(await session.settled(), { kind: "retired" });
      assert.equal(retired, true);
    },
  );
}

function nextMessage(client: Readonly<IntercomClient>) {
  return once(client, "message").then((args: readonly unknown[]) =>
    envelope({ from: args[0], message: args[1] }),
  );
}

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
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    const env = { ...process.env, HOME: root, TMPDIR: root, TMP: root, TEMP: root };
    // Keep this process's socket discovery consistent with its isolated broker.
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = root;
    const credentials = join(root, "credentials");
    const project = join(root, "future-project");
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
      config.clients = records(config.clients).filter((client) => client.name === "grok-bot");
      const [grokClient] = records(config.clients);
      assert.ok(grokClient !== undefined, "expected the grok-bot client");
      grokClient.launch = {
        packageRoot: "/retired/pi",
        workspaceRoots: ["/retired/project"],
        context: "LEGACY_LAUNCH_SENTINEL_NOT_FOR_LOGS",
      };
      assert.equal(config.port, 0, "each bridge can choose its own loopback port");
      assert.ok(
        Date.parse(new X509Certificate(readFileSync(credential.cert)).validTo) - Date.now() >
          9 * 365 * 24 * 60 * 60 * 1000,
        "explicit unattended credentials can remain valid for ten years",
      );
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      broker = start("src/pi-intercom/broker/broker.ts", [], env);
      await broker.wait(/Intercom broker started/);
      const peer = await agent("known-peer");
      const intruder = await agent("wrong-replier");
      bridge = start("test/fixtures/intercom-bridge-inbox.ts", ["--config", configPath], env);
      const activeBridge = bridge;
      const activeBroker = broker;
      const { url, api, host } = await bridgeApi(activeBridge, credential);
      assert.equal(host, "127.0.0.1");
      assert.equal(
        activeBridge
          .output()
          .trim()
          .split("\n")
          .map(json)
          .filter((row) => row.event === "deprecated_config_field").length,
        1,
        "legacy launch policy produces one metadata warning, not a startup failure",
      );
      assert.ok(!activeBridge.output().includes("LEGACY_LAUNCH_SENTINEL_NOT_FOR_LOGS"));

      await t.test("mutual authentication, least privilege and real remote CLI", async () => {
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
          new RegExp(`"requestId":"${text(listed.body.requestId)}"`),
          auditFrom,
        );
        const rejections = new Map<string, UnknownRecord>();
        for (const row of activeBridge.output().slice(auditFrom).trim().split("\n").map(json)) {
          if (row.event === "connection_rejected") {
            const { timestamp, ...fields } = row;
            assert.equal(typeof timestamp, "string");
            rejections.set(text(fields.remote), fields);
          }
        }
        assert.ok(!rejections.has(probe), "a probe that sent nothing is not a rejected client");
        assert.deepEqual(rejections, expected);
        const registered = await api("register", {});
        assert.equal(registered.body.name, "grok-bot");
        const remoteId = text(registered.body.sessionId);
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
        assert.equal(record(labelDenied.body.error).code, "invalid_input");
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
        const result = json(
          (
            await exec(process.execPath, [join(repo, "scripts/intercom-remote.mjs"), "list"], {
              env: cliEnv,
            })
          ).stdout,
        );
        assert.equal(result.ok, true);
        assert.equal(
          records(result.sessions).find((row) => row.id === peer.sessionId)?.name,
          "known-peer",
        );
        assert.ok(
          records(result.sessions).every(
            (row) => row.topics === undefined && row.subscriptions === undefined,
          ),
        );
        const receiving = nextMessage(peer);
        const sent = await api("send", {
          to: text(peer.sessionId).slice(0, 8),
          message: "BODY_SENTINEL_NOT_FOR_LOGS",
        });
        assert.equal(sent.body.accepted, true);
        const received = await receiving;
        assert.equal(received.from.id, remoteId);
        assert.equal(received.message.id, sent.body.id);
        assert.match(
          text(sent.body.id),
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
          assert.equal(receipt.body.accepted, true);
          assert.equal(receipt.body.id, messageId);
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
          assert.equal(cliReceipt.accepted, true);
          if (messageId === undefined) {
            assert.match(
              text(cliReceipt.id),
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            );
            assert.notEqual(cliReceipt.id, sent.body.id);
          } else {
            assert.equal(cliReceipt.id, messageId);
          }
          const cliMessage = await cliIncoming;
          assert.equal(cliMessage.message.id, cliReceipt.id);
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
            assert.equal(record(rejected.body.error).code, "invalid_input");
            assert.equal(record(rejected.body.error).message, "Invalid message ID.");
          }
          for (const [action, body] of [["register", {}]] as const) {
            const rejected = await api(action, { ...body, messageId: "send-only" });
            assert.equal(rejected.status, 400);
            assert.equal(record(rejected.body.error).code, "invalid_input");
            assert.equal(record(rejected.body.error).message, 'Unknown field "messageId".');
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
                record(error.cause).code === 2 &&
                error.message.includes('"code":"invalid_arguments"') &&
                error.message.includes(reason),
            );
          }
          const fence = nextMessage(peer);
          const sent = await api("send", { to: peer.sessionId, message: "ID rejection fence" });
          assert.equal(sent.body.accepted, true);
          assert.equal((await fence).message.id, sent.body.id);
          assert.deepEqual(
            received,
            [sent.body.id],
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
          assert.equal(sent.body.accepted, true);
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
          assert.deepEqual((await api("ack", { ids: [unrelated.id, reply.id] })).body.acked, [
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
          const remoteId = text((await api("register", {})).body.sessionId);
          const before = await api("inbox");
          let lastId = "";
          for (let index = messages(before.body).length; index <= 256; index++) {
            // Broker acknowledgements bound each publication and preserve inbox fill order.
            lastId = (await peer.send(remoteId, { text: `bounded notice ${index}` })).id;
          }
          await activeBridge.wait(new RegExp(`"messageId":"${lastId}"`));
          const full = await api("inbox");
          assert.equal(messages(full.body).length, 256);
          assert.equal(full.body.overflow, true);
          assert.equal(full.body.lostMessages, 1);
          assert.equal(
            (await peer.listSessions()).find((row) => row.id === remoteId)?.status,
            "degraded",
          );
          const offset = activeBridge.output().length;
          const waiting = api(`inbox?after=${text(full.body.nextCursor)}&waitMs=10000`, undefined, {
            signal: AbortSignal.timeout(3000),
          });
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
          assert.equal(released.body.nextCursor, full.body.nextCursor);
          assert.equal(
            released.body.lostMessages,
            2,
            "a volatile duplicate releases the wait on its recorded loss",
          );
          assert.equal(released.body.overflow, true);
          await api("ack", { ids: messages(full.body).map((item) => item.message.id) });
          assert.equal(messages((await api("inbox")).body).length, 0);
        },
      );

      await t.test(
        "cancelling admitted sends retires the generation and accounts for volatile mail",
        async () => {
          const remoteId = text((await api("register", {})).body.sessionId);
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
                assert.equal(record(probe.body.error).code, "too_many_requests");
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
            (await api("register", {})).body.sessionId,
            remoteId,
            "certificate-bound peer ID survives generation retirement",
          );
          const recovered = (await api("inbox")).body;
          assert.deepEqual(messages(recovered), []);
          assert.equal(recovered.lostMessages, Number(baseline.lostMessages) + 1);
          assert.equal(recovered.overflow, true, "discarded volatile mail remains visible as loss");
        },
      );

      await t.test("an unanswered broker session list returns the list deadline", async () => {
        activeBroker.child.kill("SIGSTOP");
        try {
          const late = await api("list");
          assert.equal(late.status, 504);
          assert.equal(record(late.body.error).code, "list_timeout");
        } finally {
          activeBroker.child.kill("SIGCONT");
        }
        assert.equal((await api("list")).body.ok, true);
      });

      await t.test("broker outage does not hang or replace the broker", async () => {
        await stop(activeBroker.child);
        const down = await api("list");
        assert.equal(down.status, 503);
        assert.equal(record(down.body.error).code, "broker_unavailable");
        broker = start("src/pi-intercom/broker/broker.ts", [], env);
        await broker.wait(/Intercom broker started/);
        await peer.connect({ name: "known-peer", cwd: root, model: "fixture", status: "idle" });
        assert.equal((await api("list")).body.ok, true);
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
          assert.equal((await api("register", {}, newTls)).body.name, "grok-bot");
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
          assert.equal((await api("register", {}, renewedTls)).body.ok, true);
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
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
      if (previousTmp === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previousTmp;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "an audit file starts a new generation before passing 32 MiB and keeps the previous one",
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
      const generation = 32 * 1024 * 1024;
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
        () => current().some((row) => row.event === "listening"),
        "the listening event in a new audit generation",
        15000,
      );
      assert.equal(statSync(previous).size, generation, "the full generation is kept whole");
      assert.equal(statSync(audit).mode & 0o777, 0o600);
      const ready = current().find((row) => row.event === "listening");
      assertDefined(ready);
      const api = bridgeRequest(`https://127.0.0.1:${numberValue(ready.port)}`, credential);
      const { requestId } = (await api("list")).body;
      await waitFor(
        () => current().some((row) => row.event === "request" && row.requestId === requestId),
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
  "persistent mailbox survives restart, lease, broker outage and bounded paging",
  { timeout: 60000 },
  async (t) => {
    const root = mkdtempSync("/tmp/pib-mailbox-");
    const previous = process.env.PI_CODING_AGENT_DIR;
    const previousTmp = process.env.TMPDIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.TMPDIR = root;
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
      config.port = 0;
      config.stateDir = join(root, "mailbox");
      mkdirSync(text(config.stateDir), { mode: 0o700 });
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      broker = start("src/pi-intercom/broker/broker.ts", [], env);
      await broker.wait(/Intercom broker started/);
      await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" });
      bridge = start("src/pi-intercom/bridge.ts", ["--config", configPath], env);
      const first = await bridgeApi(bridge, credential);
      const remoteId = text((await first.api("register", {})).body.sessionId);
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
        text(config.stateDir),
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
          assert.deepEqual((await api("ack", { ids: [notice.id, question.id] })).body.acked, [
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
          assert.equal(record(offline.body.error).code, "peer_offline");
          await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" }, senderId);
          const receiving = nextMessage(peer);
          assert.equal(
            (
              await api("send", {
                to: senderId,
                replyTo: saved.message.id,
                message: "saved sender answer",
              })
            ).body.accepted,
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
          assert.equal(empty.body.nextCursor, "0");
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
            new RegExp(`"requestId":"${text(released.body.requestId)}".*"result":"ok"`),
            auditFrom,
          );
          const audit = bridge.output().slice(auditFrom);
          assert.ok(!audit.includes(text(empty.body.requestId)));
          assert.doesNotMatch(audit, /"event":"inbox_wait"/);
          assert.match(audit, new RegExp(`"event":"received".*"messageId":"${passive.id}"`));
          const db = new DatabaseSync(mailboxPath);
          try {
            const row = db.prepare("SELECT envelope,acked FROM mailbox WHERE id=?").get(passive.id);
            assertDefined(row);
            assert.equal(row.acked, 0);
            assert.equal(envelope(json(text(row.envelope))).message.id, passive.id);
          } finally {
            db.close();
          }
          const backlog = await api("inbox?waitMs=10000", undefined, {
            signal: AbortSignal.timeout(3000),
          });
          assert.deepEqual(backlog.body.messages, released.body.messages);
          assert.equal(backlog.body.nextCursor, released.body.nextCursor);
          assert.deepEqual((await api("inbox?waitMs=0")).body.messages, released.body.messages);
          const cliImmediate = json(
            (
              await exec(
                process.execPath,
                [join(repo, "scripts/intercom-remote.mjs"), "inbox", "--wait-ms=0"],
                { env: cliEnv },
              )
            ).stdout,
          );
          assert.deepEqual(cliImmediate.messages, released.body.messages);
          await api("ack", { ids: [passive.id] });

          const ask = await peer.send(remoteId, { text: "retained ask" });
          await bridge.wait(new RegExp(`"messageId":"${ask.id}"`));
          const tail = text((await api("inbox")).body.nextCursor);
          assert.deepEqual((await api("ack", { ids: [ask.id] })).body.acked, [ask.id]);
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
          assert.equal(unmatched.nextCursor, futureCursor, "notifications never advance a cursor");

          offset = bridge.output().length;
          const cliWait = exec(
            process.execPath,
            [
              join(repo, "scripts/intercom-remote.mjs"),
              "inbox",
              "--after",
              text(page.nextCursor),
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
            (await api("ack", { ids: [activeNotice.id, cliNotice.id] })).body.acked,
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
          assert.equal(asking.body.accepted, true);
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
          assert.deepEqual((await api("ack", { ids: [reply.id] })).body.acked, [reply.id]);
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
          assert.equal(record(excess.body.error).code, "too_many_requests");
          for (const controller of controllers) {
            controller.abort();
          }
          await Promise.all(pending);
          await bridge.wait(
            /(?:[\s\S]*?"event":"request"[^\n]*"result":"client_aborted"){8}/,
            offset,
          );
          assert.equal((await api("register", {})).body.sessionId, remoteId);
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
          assert.equal(firstPage.hasMore, true);
          assert.equal(firstPage.overflow, false);
          assert.equal(firstPage.lostMessages, 0);
          assert.deepEqual((await api("inbox")).body.messages, firstPage.messages);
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
            assert.ok(Buffer.byteLength(JSON.stringify(page.messages)) <= 4 * 1024 * 1024 + 256);
            observed.push(...items.map((item) => item.message.id));
            after = text(page.nextCursor);
            more = page.hasMore === true;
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
                  text(firstPage.nextCursor),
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
                record(error.cause).code === 2 &&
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
              (error: unknown) => error instanceof Error && record(error.cause).code === 2,
            );
          }
          const ackFirst = expected.slice(0, 256);
          assert.deepEqual((await api("ack", { ids: ackFirst })).body.acked, ackFirst);
          assert.deepEqual(
            (await api("ack", { ids: expected.slice(256) })).body.acked,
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
              .find((row) => row.event === "fixture_clock");
            assertDefined(clock);
            return [clock.clientSockets, clock.lists];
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
            assert.ok(!bridge.output().includes(text(timeout.body.requestId)));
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
          assert.deepEqual((await api("ack", { ids: [ordinary.id, obligation.id] })).body.acked, [
            ordinary.id,
            obligation.id,
          ]);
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
            ).body.accepted,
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
          assert.equal(record(down.body.error).code, "broker_disconnected");
          await bridge.wait(/"event":"session_closed".*"result":"broker_disconnected"/, offset);
          broker = start("src/pi-intercom/broker/broker.ts", [], env);
          await broker.wait(/Intercom broker started/);
          await peer.connect({ name: "saved-sender", cwd: root, model: "fixture" });
          await api("register", {});

          const clients = config.clients;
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
              config.clients = [];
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
            assert.ok(result === null || result.body.ok === false, "no revoked data is exposed");
            if (mode !== "shutdown") {
              // The denied generation owns its socket until retirement, even after HTTP ends.
              await bridge.wait(/"event":"session_closed"/, offset);
            }
            config.clients = clients;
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
            assert.equal((await api("register", {})).body.ok, true);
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
          const clients = config.clients;
          config.clients = [
            ...records(clients),
            { fingerprint256: short.fingerprint256, name: "short-lived", cwd: root },
          ];
          writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
          let offset = bridge.output().length;
          bridge.child.kill("SIGHUP");
          await bridge.wait(/"event":"allowlist_reloaded"/, offset);
          const shortApi = (await bridgeApi(bridge, short)).api;
          const shortId = text((await shortApi("register", {})).body.sessionId);
          offset = bridge.output().length;
          const pending = shortApi("inbox?waitMs=10000").catch(() => null);
          await bridge.wait(/"event":"fixture_inbox"/, offset);
          const result = await pending;
          assert.ok(result === null || result.body.ok === false);
          await bridge.wait(
            /"event":"session_closed".*"name":"short-lived".*"result":"certificate_expired"/,
            offset,
          );
          await assert.rejects(shortApi("inbox"));
          assert.ok(!(await peer.listSessions()).some((row) => row.id === shortId));
          config.clients = clients;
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
            assert.equal(failed.overflow, true);
            assert.equal(failed.storageError, true);
            assert.equal(failed.lostMessages, 1);
            assert.equal(messages(failed).length, 0);
            assert.deepEqual((await api("inbox")).body.messages, failed.messages);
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
            assert.equal((await api("inbox")).body.lostMessages, 1);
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
            assert.equal(rejected.body.ok, false);
            assert.equal(rejected.status, 507);
            assert.equal(record(rejected.body.error).code, "mailbox_storage_failed");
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
        symlinkSync(text(config.stateDir), link);
        const publicDir = join(root, "public");
        mkdirSync(publicDir, { mode: 0o755 });
        chmodSync(publicDir, 0o755);
        for (const dir of [link, publicDir]) {
          config.stateDir = dir;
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
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
      if (previousTmp === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previousTmp;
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
      const legacyDbPath = join(root, `${"A".repeat(64)}.sqlite`);
      const legacyDb = new DatabaseSync(legacyDbPath);
      try {
        legacyDb.exec(`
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
          CREATE INDEX asks ON mailbox(ask) WHERE ask=1 AND acked=0;
          INSERT INTO mailbox(id,envelope,bytes,receivedAt,acked,ask,notified)
          VALUES('pre-psa-231','{"from":{"id":"saved-sender","cwd":"/fixture","model":"fixture"},"message":{"id":"pre-psa-231","timestamp":0,"expectsReply":true,"replyTo":"old","content":{"text":"migrated row"}}}',180,100,0,1,0);
        `);
      } finally {
        legacyDb.close();
      }
      chmodSync(legacyDbPath, 0o600);
      const first = await run(`
      const from = {id:"saved-sender",cwd:"/fixture",model:"fixture"};
      const migrated = mailbox.page(0,256);
      mailbox.add({from,message:{id:"notice",timestamp:1,content:{text:"notice payload"}}});
      mailbox.add({from,message:{id:"ask",timestamp:2,content:{text:"ask payload"}}});
      const ack = mailbox.ack(["pre-psa-231","notice","ask"]);
      console.log(JSON.stringify({migrated,ack,inbox:mailbox.page(0,256),wake:mailbox.pendingNotifications()}));
    `);
      const [migratedRow] = messages(record(first.migrated));
      assertDefined(migratedRow);
      assert.equal(migratedRow.message.id, "pre-psa-231");
      assert.equal(Object.hasOwn(record(migratedRow.message), "expectsReply"), false);
      assert.equal(Object.hasOwn(record(migratedRow.message), "replyTo"), false);
      const migratedDb = new DatabaseSync(join(root, `${"A".repeat(64)}.sqlite`));
      try {
        const columns = migratedDb.prepare("PRAGMA table_info(mailbox)").all();
        assert.equal(
          columns.some((col) => col.name === "ask"),
          true,
          "retains ask column so prior-release bridge rollback stays openable",
        );
        // Simulate rolling back to the prior compiled bridge release (`CREATE INDEX asks` + `INSERT ... ask`).
        migratedDb.exec("CREATE INDEX IF NOT EXISTS asks ON mailbox(ask) WHERE ask=1 AND acked=0;");
        migratedDb
          .prepare(
            'INSERT INTO mailbox(id,envelope,bytes,ask,receivedAt,notified) VALUES(\'rollback-probe\',\'{"from":{"id":"saved-sender","cwd":"/fixture","model":"fixture"},"message":{"id":"rollback-probe","timestamp":5,"content":{"text":"rollback"}}}\',140,1,200,1)',
          )
          .run();
        migratedDb.prepare("DELETE FROM mailbox WHERE id='rollback-probe'").run();
      } finally {
        migratedDb.close();
      }
      // Also verify an intermediate database lacking `ask` restores the column and `asks` index on open.
      const asklessDbPath = join(root, `${"B".repeat(64)}.sqlite`);
      const asklessDb = new DatabaseSync(asklessDbPath);
      try {
        asklessDb.exec(`
          CREATE TABLE mailbox(
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            envelope TEXT,
            bytes INTEGER NOT NULL,
            receivedAt INTEGER NOT NULL,
            acked INTEGER NOT NULL DEFAULT 0,
            notified INTEGER NOT NULL DEFAULT 1
          );
        `);
      } finally {
        asklessDb.close();
      }
      chmodSync(asklessDbPath, 0o600);
      await exec(process.execPath, [
        "--input-type=module",
        "-e",
        `import { Mailbox } from ${JSON.stringify(module)};
           const mb = new Mailbox(${JSON.stringify(root)}, ${JSON.stringify("B".repeat(64))}, true);
           mb.add({from:{id:"s",cwd:"/f",model:"m"},message:{id:"restored",timestamp:1,content:{text:"ok"}}});
           mb.close();`,
      ]);
      const restoredDb = new DatabaseSync(asklessDbPath);
      try {
        const cols = restoredDb.prepare("PRAGMA table_info(mailbox)").all();
        assert.equal(
          cols.some((col) => col.name === "ask"),
          true,
        );
        const idxs = restoredDb.prepare("PRAGMA index_list(mailbox)").all();
        assert.equal(
          idxs.some((idx) => idx.name === "asks"),
          true,
        );
      } finally {
        restoredDb.close();
      }
      assert.deepEqual(record(first.ack).acked, ["pre-psa-231", "notice", "ask"]);
      assert.deepEqual(messages(record(first.inbox)), []);
      assert.deepEqual(record(first.wake).messages, []);
      const second = await run(`
      const restored = mailbox.pendingNotifications();
      mailbox.retireNotification("pre-psa-231");
      mailbox.retireNotification("notice");
      mailbox.retireNotification("ask");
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
      const db = new DatabaseSync(${JSON.stringify(join(root, `${"A".repeat(64)}.sqlite`))});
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
      assert.deepEqual(record(second.restored), record(first.wake));
      assert.equal(second.replay, "duplicate");
      assert.deepEqual(
        messages(record(second.stillUnread)).map((item) => item.message.id),
        ["notify-first"],
      );
      assert.deepEqual(record(second.rearmed).messages, [], "re-arm does not revive retired mail");
      const retained = record(second.retained).messages;
      assert.ok(Array.isArray(retained));
      assert.equal(retained.length, 1);
      assert.equal(record(retained[0]).acknowledged, true);
      assert.equal(envelope(retained[0]).message.content.text, "retained legacy intent");
      assert.equal(second.retainedReplay, "duplicate");
      assert.deepEqual(messages(record(second.inbox)), []);
      assert.deepEqual(record(second.wake).messages, []);
      const group = ["group-1", "group-2", "group-3"];
      const db = new DatabaseSync(join(root, `${"A".repeat(64)}.sqlite`));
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
        assert.deepEqual(failed.fault, { status: 507, code: "mailbox_storage_failed" });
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
      assert.deepEqual(ids(retried.unread), group, "a failed ACK group transfers no payload");
      assert.deepEqual(ids(retried.wake), group, "a failed ACK group retires no wake intent");
      assert.deepEqual(record(retried.ack).acked, group);
    } finally {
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
      const clients = records(record(readJson(configPath)).clients);
      assert.equal(
        clients.find((client) => client.name === "grok-bot")?.fingerprint256,
        original.fingerprint256,
      );
      const rotationConfig = record(readJson(configPath));
      const identity = records(rotationConfig.clients).find((client) => client.name === "grok-bot");
      assertDefined(identity);
      identity.wake = { envFile: join(root, "private-wake.env") };
      writeFileSync(configPath, JSON.stringify(rotationConfig), { mode: 0o600 });
      const rotated = parseCredential(
        json((await exec(process.execPath, [tool, "issue", dir, "grok-bot"])).stdout),
      );
      assert.notEqual(rotated.fingerprint256, original.fingerprint256);
      assert.deepEqual(
        records(record(readJson(configPath)).clients).find((client) => client.name === "grok-bot")
          ?.wake,
        identity.wake,
        "certificate rotation preserves the local wake policy",
      );
      await exec(process.execPath, [tool, "revoke", dir, "grok-bot"]);
      assert.ok(
        !records(record(readJson(configPath)).clients).some((client) => client.name === "grok-bot"),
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
