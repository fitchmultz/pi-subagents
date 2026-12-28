import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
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
