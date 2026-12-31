import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { json, record } from "../support/assertions.ts";
import { exec } from "../support/intercom-bridge.ts";
import { envelope, messages, repo } from "../support/intercom-bridge-integration.ts";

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
