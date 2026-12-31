import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { useFakeTimers } from "sinon";
import type { Identity } from "../../src/pi-intercom/bridge-config.ts";
import {
  Mailbox,
  type MailboxLease,
  type PendingNotification,
} from "../../src/pi-intercom/bridge-mailbox.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { WakeDeliveries } from "../../src/pi-intercom/bridge-wake.ts";

class FlakyMailbox extends Mailbox {
  available = true;
  failRejectUnclassified = false;
  failRetireNotification = false;
  reads = 0;
  override nextNotification(
    actionable: (entry: PendingNotification) => boolean,
  ): PendingNotification | undefined {
    this.reads++;
    if (!this.available) {
      throw new Fault(507, "mailbox_storage_failed", "Mailbox storage unavailable.");
    }
    return super.nextNotification(actionable);
  }
  override rejectUnclassified(id: string): boolean {
    if (this.failRejectUnclassified) {
      throw new Fault(507, "mailbox_storage_failed", "Mailbox write unavailable.");
    }
    return super.rejectUnclassified(id);
  }
  override retireNotification(id: string): void {
    if (this.failRetireNotification) {
      throw new Fault(507, "mailbox_storage_failed", "Mailbox write unavailable.");
    }
    super.retireNotification(id);
  }
}

nodeTest("mailbox-unavailable wake retries back off and ignore healthy commits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pib-wake-backoff-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const clock = useFakeTimers({
    now: 1_800_000_000_000,
    toFake: ["Date", "setTimeout", "clearTimeout"],
  });
  let lease: FlakyMailbox | undefined;
  const deliveries = new WakeDeliveries(
    stateDir,
    () => true,
    (fingerprint, notifications) => {
      const mailbox = new FlakyMailbox(stateDir, fingerprint, notifications);
      lease = mailbox;
      const mailboxLease: MailboxLease = {
        mailbox,
        release: () => mailbox.close(),
      };
      return mailboxLease;
    },
  );
  t.after(async () => {
    await deliveries.stop();
    clock.restore();
    rmSync(root, { recursive: true, force: true });
  });
  const started = Date.now();
  const identity: Identity = {
    fingerprint256: "a".repeat(64),
    name: "bot",
    cwd: root,
    wake: { envFile: "/unused", url: "https://example.com/wake", key: "k" },
  };
  deliveries.session(identity, started + 3_600_000);
  await clock.tickAsync(0);
  assert.ok(lease !== undefined, "expected a mailbox lease");
  const mailbox = lease;
  const readsAtFailure = mailbox.reads;
  mailbox.available = false;

  deliveries.changed("mailbox-commit");
  await clock.tickAsync(0);
  assert.equal(mailbox.reads, readsAtFailure + 1, "first unavailable scan set the retry deadline");
  await clock.tickAsync(1_000);
  deliveries.changed("mailbox-commit");
  await clock.tickAsync(0);
  assert.equal(
    mailbox.reads,
    readsAtFailure + 1,
    "an unrelated commit must not probe the failed mailbox",
  );
  await clock.tickAsync(13_999);
  assert.equal(mailbox.reads, readsAtFailure + 1, "no retry before the first backoff deadline");
  await clock.tickAsync(1);
  assert.equal(mailbox.reads, readsAtFailure + 2, "retry runs at the first backoff deadline");
  await clock.tickAsync(29_999);
  assert.equal(mailbox.reads, readsAtFailure + 2, "no retry before the doubled backoff deadline");
  await clock.tickAsync(1);
  assert.equal(mailbox.reads, readsAtFailure + 3, "retry runs at the doubled deadline");

  mailbox.available = true;
  await clock.tickAsync(60_000);
  const readsAfterRecovery = mailbox.reads;
  assert.equal(
    readsAfterRecovery,
    readsAtFailure + 4,
    "clean scan clears the unavailable delivery",
  );
  mailbox.available = false;
  deliveries.changed("mailbox-commit");
  await clock.tickAsync(0);
  const readsAtSecondFailure = mailbox.reads;
  assert.equal(readsAtSecondFailure, readsAfterRecovery + 1);
  await clock.tickAsync(14_999);
  assert.equal(mailbox.reads, readsAtSecondFailure);
  await clock.tickAsync(1);
  assert.equal(
    mailbox.reads,
    readsAtSecondFailure + 1,
    "a clean scan resets storage backoff to the initial delay",
  );
});

function captureAuditLogs(t: TestContext, logs: string[]) {
  const originalWrite = process.stdout.write.bind(process.stdout);
  return t.mock.method(process.stdout, "write", (chunk: string | Uint8Array): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (text.startsWith('{"timestamp":')) {
      logs.push(text);
      return true;
    }
    return originalWrite(chunk);
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

nodeTest("failed wake rearm does not supersede an in-flight rejection", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pib-wake-rearm-"));
  const clock = useFakeTimers({
    now: 1_800_000_000_000,
    toFake: ["Date", "setTimeout", "clearTimeout"],
  });
  const fp = "a".repeat(64);
  const mailbox = new Mailbox(stateDir, fp, true);
  const deliveries = new WakeDeliveries(
    stateDir,
    () => true,
    () => ({
      mailbox,
      release: () => mailbox.close(),
    }),
  );
  const response = Promise.withResolvers<Response>();
  const fetchMock = t.mock.method(globalThis, "fetch", () => response.promise);
  const logs: string[] = [];
  const stdoutMock = captureAuditLogs(t, logs);
  const quota = join(stateDir, "wake-quota.sqlite");
  const identity = {
    fingerprint256: fp,
    name: "bot",
    cwd: stateDir,
    wake: { envFile: join(stateDir, "wake.env"), url: "https://example.com/wake", key: "k" },
  };
  try {
    deliveries.session(identity, Date.now() + 3_600_000);
    assert.equal(
      mailbox.add({
        from: { id: "sender", name: "sender", cwd: stateDir, model: "test" },
        message: { id: "pending", timestamp: Date.now(), content: { text: "please review?" } },
      }),
      "stored",
    );
    deliveries.changed("mailbox-commit");
    await clock.tickAsync(2_001);
    assert.equal(fetchMock.mock.callCount(), 1, "the webhook is already in flight");
    chmodSync(quota, 0o644);
    assert.throws(() => deliveries.rearm(), /mode 0600/);
    chmodSync(quota, 0o600);
    response.resolve(new Response("{}", { status: 413 }));
    await clock.tickAsync(1);
    assert.match(logs.join(""), /"result":"http_rejected"[^\n]*"disposition":"retired"/u);
    assert.deepEqual(mailbox.pendingNotifications().messages, []);
  } finally {
    chmodSync(quota, 0o600);
    response.resolve(new Response(null, { status: 202 }));
    await deliveries.stop();
    fetchMock.mock.restore();
    stdoutMock.mock.restore();
    clock.restore();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

nodeTest(
  "stalled 2xx wake body cancel still logs accepted without global storage backoff",
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pib-wake-cancel-"));
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const clock = useFakeTimers({
      now: 1_800_000_000_000,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const boxes = new Map<string, Mailbox>();
    const deliveries = new WakeDeliveries(
      stateDir,
      () => true,
      (fingerprint, notifications) => {
        const mailbox = new Mailbox(stateDir, fingerprint, notifications);
        boxes.set(fingerprint, mailbox);
        return { mailbox, release: () => mailbox.close() };
      },
    );
    const logs: string[] = [];
    const stdoutMock = captureAuditLogs(t, logs);
    const requests: string[] = [];
    const fetchMock = t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
      requests.push(requestUrl(input));
      const stream = new ReadableStream({
        cancel() {
          return Promise.reject(new Error("body reset"));
        },
      });
      return Promise.resolve(new Response(stream, { status: 202 }));
    });
    try {
      const started = Date.now();
      const fpA = "a".repeat(64);
      const fpB = "b".repeat(64);
      deliveries.session(
        {
          fingerprint256: fpA,
          name: "bot-a",
          cwd: root,
          wake: { envFile: "/unused", url: "https://example.com/wake-a", key: "k" },
        },
        started + 3_600_000,
      );
      deliveries.session(
        {
          fingerprint256: fpB,
          name: "bot-b",
          cwd: root,
          wake: { envFile: "/unused", url: "https://example.com/wake-b", key: "k" },
        },
        started + 3_600_000,
      );
      const boxA = boxes.get(fpA);
      const boxB = boxes.get(fpB);
      assert.ok(boxA !== undefined && boxB !== undefined);
      const from = { id: "sender", name: "sender", cwd: root, model: "test" };
      assert.equal(
        boxA.add({
          from,
          message: { id: "m-a", timestamp: started, content: { text: "hello a?" } },
        }),
        "stored",
      );
      assert.equal(
        boxB.add({
          from,
          message: { id: "m-b", timestamp: started, content: { text: "hello b?" } },
        }),
        "stored",
      );
      deliveries.changed("mailbox-commit");
      await clock.tickAsync(2_000);
      await clock.tickAsync(1);
      assert.deepEqual(requests, ["https://example.com/wake-a", "https://example.com/wake-b"]);
      const output = logs.join("");
      assert.match(output, /"name":"bot-a","messageId":"m-a","result":"accepted","status":202/);
      assert.match(output, /"name":"bot-b","messageId":"m-b","result":"accepted","status":202/);
      assert.doesNotMatch(output, /"result":"storage_unavailable"/);
    } finally {
      stdoutMock.mock.restore();
      fetchMock.mock.restore();
      await deliveries.stop();
      clock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "apply mailbox write failures back off only that delivery while shared WakeState errors stay global",
  async (t) => {
    for (const scenario of [
      {
        label: "unclassified",
        status: 400,
        body: "{}",
        failFlag: "failRejectUnclassified" as const,
      },
      { label: "message", status: 413, body: "{}", failFlag: "failRetireNotification" as const },
    ]) {
      const root = mkdtempSync(join(tmpdir(), `pib-wake-apply-${scenario.label}-`));
      const stateDir = join(root, "state");
      mkdirSync(stateDir, { mode: 0o700 });
      const clock = useFakeTimers({
        now: 1_800_000_000_000,
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      const boxes = new Map<string, FlakyMailbox>();
      const deliveries = new WakeDeliveries(
        stateDir,
        () => true,
        (fingerprint, notifications) => {
          const mailbox = new FlakyMailbox(stateDir, fingerprint, notifications);
          boxes.set(fingerprint, mailbox);
          return { mailbox, release: () => mailbox.close() };
        },
      );
      const logs: string[] = [];
      const stdoutMock = captureAuditLogs(t, logs);
      const requests: string[] = [];
      const fetchMock = t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
        const url = requestUrl(input);
        requests.push(url);
        if (url.endsWith("/wake-flaky")) {
          return Promise.resolve(
            new Response(scenario.body, {
              status: scenario.status,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(null, { status: 202 }));
      });
      try {
        const started = Date.now();
        const fpFlaky = "1".repeat(64);
        const fpHealthy = "2".repeat(64);
        deliveries.session(
          {
            fingerprint256: fpFlaky,
            name: "flaky",
            cwd: root,
            wake: { envFile: "/unused", url: "https://example.com/wake-flaky", key: "k" },
          },
          started + 3_600_000,
        );
        deliveries.session(
          {
            fingerprint256: fpHealthy,
            name: "healthy",
            cwd: root,
            wake: { envFile: "/unused", url: "https://example.com/wake-healthy", key: "k" },
          },
          started + 3_600_000,
        );
        const flakyBox = boxes.get(fpFlaky);
        const healthyBox = boxes.get(fpHealthy);
        assert.ok(flakyBox !== undefined && healthyBox !== undefined);
        flakyBox[scenario.failFlag] = true;
        const from = { id: "sender", name: "sender", cwd: root, model: "test" };
        assert.equal(
          flakyBox.add({
            from,
            message: { id: "m-flaky", timestamp: started, content: { text: "flaky?" } },
          }),
          "stored",
        );
        assert.equal(
          healthyBox.add({
            from,
            message: { id: "m-healthy", timestamp: started, content: { text: "healthy?" } },
          }),
          "stored",
        );
        deliveries.changed("mailbox-commit");
        await clock.tickAsync(2_000);
        await clock.tickAsync(1);
        assert.deepEqual(requests, [
          "https://example.com/wake-flaky",
          "https://example.com/wake-healthy",
        ]);
        const output = logs.join("");
        assert.match(output, /"name":"flaky","result":"mailbox_unavailable"/);
        assert.match(output, /"name":"healthy","messageId":"m-healthy","result":"accepted"/);
        assert.doesNotMatch(output, /"result":"storage_unavailable"/);
        const readsAfterFailure = flakyBox.reads;
        deliveries.changed("mailbox-commit");
        await clock.tickAsync(14_998);
        assert.equal(
          flakyBox.reads,
          readsAfterFailure,
          `${scenario.label}: flaky delivery must stay backed off until its retryAt`,
        );

        // Shared WakeState failure must still escalate to global storage_unavailable.
        const quotaPath = join(stateDir, "wake-quota.sqlite");
        chmodSync(quotaPath, 0o644);
        await clock.tickAsync(1);
        assert.match(logs.join(""), /"result":"storage_unavailable"/);
        chmodSync(quotaPath, 0o600);
      } finally {
        chmodSync(join(stateDir, "wake-quota.sqlite"), 0o600);
        stdoutMock.mock.restore();
        fetchMock.mock.restore();
        await deliveries.stop();
        clock.restore();
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);
