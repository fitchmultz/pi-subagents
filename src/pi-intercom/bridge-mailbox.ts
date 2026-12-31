import type { DatabaseSync, SQLTagStore } from "node:sqlite";
import { privateDatabase, runSql } from "./bridge-storage.ts";
import { isRecord, type UnknownRecord } from "../shared/unknown.ts";
import {
  normalizeMessage,
  normalizeSessionInfo,
  withoutMachineKey,
  type Message,
  type SessionInfo,
} from "./types.ts";
import {
  Fault,
  INBOX_BYTES,
  INBOX_COUNT,
  fingerprint as certificateFingerprint,
} from "./bridge-protocol.ts";

export interface Envelope {
  readonly from: SessionInfo;
  readonly message: Message;
}

interface Entry extends Envelope {
  readonly sequence: number;
  readonly bytes: number;
}

export interface InboxPage {
  readonly messages: readonly Envelope[];
  readonly nextCursor: string;
  readonly hasMore: boolean;
}
export interface PendingNotification extends Envelope {
  readonly receivedAt: number;
  readonly acknowledged: boolean;
}
export interface NotificationPage extends InboxPage {
  readonly messages: readonly PendingNotification[];
}

const PARK_AFTER = 5;
const NOTIFICATION_BATCH = 32;
const SQL_IN_CHUNK = 500;

function database(stateDir: string, fingerprint: string): DatabaseSync {
  const { db } = privateDatabase(stateDir, `${certificateFingerprint(fingerprint)}.sqlite`);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        envelope TEXT,
        bytes INTEGER NOT NULL,
        ask INTEGER NOT NULL DEFAULT 0,
        receivedAt INTEGER NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0,
        notified INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS unread ON mailbox(sequence) WHERE acked=0;
      CREATE INDEX IF NOT EXISTS notifications ON mailbox(sequence) WHERE notified=0;
      CREATE TABLE IF NOT EXISTS wake_rejections(id TEXT PRIMARY KEY, attempts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS losses (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        count INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO losses VALUES(1, 0);
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function decode(value: unknown): Envelope {
  const raw: unknown = typeof value === "string" ? JSON.parse(value) : undefined;
  const from = isRecord(raw) ? normalizeSessionInfo(raw["from"]) : null;
  const message = isRecord(raw) ? normalizeMessage(raw["message"]) : null;
  if (!from || !message) {
    throw new Fault(507, "mailbox_storage_failed", "Stored mailbox entry is invalid.");
  }
  return { from: withoutMachineKey(from), message };
}

type StoredPayload =
  | { readonly kind: "unacked" | "acked-notification"; readonly envelope: Envelope }
  | { readonly kind: "tombstone" };

function storedPayload(candidate: unknown, acked: number): StoredPayload {
  const value = isRecord(candidate) ? candidate : {};
  if (acked === 1 && value["notified"] !== 0) {
    return { kind: "tombstone" };
  }
  const envelope = decode(value["envelope"]);
  return { kind: acked === 1 ? "acked-notification" : "unacked", envelope };
}

type MailboxPhase =
  | { readonly kind: "open" | "degraded" | "closed" }
  | { readonly kind: "failed"; readonly fault: Fault };

export interface MailboxLease {
  readonly mailbox: Mailbox;
  readonly release: () => number;
}

/** Shares one persistent Mailbox (and SQLite FD/page cache) per peer fingerprint across bridge consumers. */
export class MailboxPool {
  private readonly stateDir: string | undefined;
  private readonly shared = new Map<string, { readonly mailbox: Mailbox; refs: number }>();

  constructor(stateDir: string | undefined) {
    this.stateDir = stateDir;
  }

  acquire(fingerprint: string, notifications = false): MailboxLease {
    if (this.stateDir === undefined) {
      const mailbox = new Mailbox(undefined, fingerprint, notifications);
      let released = false;
      return {
        mailbox,
        release: () => {
          if (released) {
            return 0;
          }
          released = true;
          return mailbox.close();
        },
      };
    }
    const key = certificateFingerprint(fingerprint);
    const existing = this.shared.get(key);
    let entry: { readonly mailbox: Mailbox; refs: number };
    if (
      existing !== undefined &&
      existing.mailbox.hasNotifications === notifications &&
      existing.mailbox.isReusable
    ) {
      existing.refs += 1;
      entry = existing;
    } else {
      entry = { mailbox: new Mailbox(this.stateDir, key, notifications), refs: 1 };
      this.shared.set(key, entry);
    }
    let released = false;
    return {
      mailbox: entry.mailbox,
      release: () => {
        if (released) {
          return 0;
        }
        released = true;
        entry.refs -= 1;
        if (entry.refs <= 0) {
          if (this.shared.get(key) === entry) {
            this.shared.delete(key);
          }
          return entry.mailbox.close();
        }
        return 0;
      },
    };
  }
}

/** Persistent payloads leave only ID tombstones after acknowledgement, preventing replay resurrection. */
export class Mailbox {
  private readonly db?: DatabaseSync | undefined;
  private readonly sql?: SQLTagStore | undefined;
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private sequence = 0;
  private phase: MailboxPhase = { kind: "open" };
  private readonly notifications: boolean;

  constructor(stateDir: string | undefined, fingerprint: string, notifications = false) {
    try {
      this.db = stateDir === undefined ? undefined : database(stateDir, fingerprint);
      this.sql = this.db?.createTagStore();
    } catch {
      this.db?.close();
      throw new Fault(507, "mailbox_storage_failed", "Cannot open private mailbox storage.");
    }
    this.notifications = notifications;
  }
  get persistent(): boolean {
    return this.db !== undefined;
  }
  get hasNotifications(): boolean {
    return this.notifications;
  }
  get isReusable(): boolean {
    return this.phase.kind === "open" || this.phase.kind === "degraded";
  }
  private requireOpen(): void {
    if (this.phase.kind === "failed") {
      throw this.phase.fault;
    }
    if (this.phase.kind === "closed") {
      throw new Fault(507, "mailbox_storage_failed", "Mailbox is closed.");
    }
  }
  private stored<T>(action: () => T): T {
    this.requireOpen();
    try {
      return action();
    } catch (error) {
      throw error instanceof Fault
        ? error
        : new Fault(507, "mailbox_storage_failed", "Mailbox storage operation failed.");
    }
  }
  add(envelope: Envelope): "stored" | "duplicate" | "lost" {
    this.requireOpen();
    if (!this.sql) {
      return this.addVolatile(envelope);
    }
    const sql = this.sql;
    return this.stored(() => {
      try {
        const payload = JSON.stringify(envelope);
        // Existing mailboxes may require an explicit value for the NOT NULL ask column.
        const inserted = sql.run`INSERT OR IGNORE INTO mailbox(id,envelope,bytes,ask,receivedAt,notified) VALUES(${envelope.message.id},${payload},${Buffer.byteLength(payload)},0,${Date.now()},${this.notifications ? 0 : 1})`;
        this.phase = { kind: "open" };
        return inserted.changes === 0 ? "duplicate" : "stored";
      } catch {
        this.phase = { kind: "degraded" };
        try {
          runSql(sql.run`UPDATE losses SET count=MIN(count+1,9007199254740991) WHERE singleton=1`);
        } catch {
          const fault = new Fault(
            507,
            "mailbox_storage_failed",
            "Mailbox admission and loss recording failed; loss count is not durable.",
            { lossRecorded: false },
          );
          this.phase = { kind: "failed", fault };
          throw fault;
        }
        return "lost";
      }
    });
  }
  private addVolatile(envelope: Envelope): "stored" | "duplicate" | "lost" {
    if (this.entries.has(envelope.message.id)) {
      return "duplicate";
    }
    const bytes = Buffer.byteLength(JSON.stringify(envelope));
    if (this.entries.size >= INBOX_COUNT || this.bytes + bytes > INBOX_BYTES) {
      return "lost";
    }
    this.entries.set(envelope.message.id, {
      ...envelope,
      bytes,
      sequence: ++this.sequence,
    });
    this.bytes += bytes;
    return "stored";
  }
  get(id: string): Envelope | undefined {
    this.requireOpen();
    if (!this.sql) {
      return this.entries.get(id);
    }
    const sql = this.sql;
    return this.stored(() => {
      const row = sql.get`SELECT envelope FROM mailbox WHERE id=${id} AND acked=0`;
      return row ? decode(row["envelope"]) : undefined;
    });
  }
  private transaction(action: () => void): void {
    this.stored(() => {
      this.db?.exec("BEGIN IMMEDIATE");
      try {
        action();
        this.db?.exec("COMMIT");
      } catch (error) {
        if (this.db?.isTransaction === true) {
          this.db.exec("ROLLBACK");
        }
        throw error;
      }
    });
  }
  ack(ids: readonly string[]): UnknownRecord {
    this.requireOpen();
    const acked: string[] = [];
    const sql = this.sql;
    const db = this.db;
    if (sql && db) {
      // One FULL commit per ACK group; a rollback leaves every listed payload and intent pending.
      this.transaction(() => {
        for (const id of ids) {
          const row = sql.get`SELECT envelope FROM mailbox WHERE id=${id} AND acked=0`;
          if (!row) {
            continue;
          }
          decode(row["envelope"]);
          const updated = sql.run`UPDATE mailbox SET acked=1, notified=1, envelope=NULL, bytes=0 WHERE id=${id} AND acked=0`;
          if (updated.changes > 0) {
            acked.push(id);
          }
        }
        for (let offset = 0; offset < acked.length; offset += SQL_IN_CHUNK) {
          const batch = acked.slice(offset, offset + SQL_IN_CHUNK);
          const placeholders = batch.map(() => "?").join(",");
          db.prepare(`DELETE FROM wake_rejections WHERE id IN (${placeholders})`).run(...batch);
        }
      });
      return { acked };
    }
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) {
        this.bytes -= entry.bytes;
        this.entries.delete(id);
        acked.push(id);
      }
    }
    return { acked };
  }
  page(after: number, limit: number): InboxPage {
    return this.readPage(after, limit, false);
  }
  pendingNotifications(after = 0, limit = INBOX_COUNT): NotificationPage {
    return this.readPage(after, limit, true);
  }
  /** Stop decoding at the first actionable item. Later corrupt mail cannot hide it. */
  nextNotification(
    actionable: (entry: PendingNotification) => boolean,
  ): PendingNotification | undefined {
    let after = 0;
    for (;;) {
      const skipped: string[] = [];
      try {
        const next = this.stored(() => {
          for (const candidate of this.candidates(after, NOTIFICATION_BATCH, true)) {
            const row = indexRow(candidate);
            const payload = storedPayload(candidate, row.acked);
            if (payload.kind === "tombstone") {
              throw new Fault(507, "mailbox_storage_failed", "Mailbox page contains a tombstone.");
            }
            const entry = {
              ...payload.envelope,
              receivedAt: row.receivedAt,
              acknowledged: payload.kind === "acked-notification",
            };
            if (actionable(entry)) {
              return entry;
            }
            skipped.push(entry.message.id);
            after = row.sequence;
          }
          return;
        });
        if (next || skipped.length < NOTIFICATION_BATCH) {
          return next;
        }
      } finally {
        // A bad row does not undo the already decoded prefix.
        if (skipped.length > 0) {
          this.retireSkipped(skipped);
        }
      }
    }
  }
  private retireSkipped(ids: readonly string[]): void {
    const retireSequential = () => {
      for (const id of ids) {
        this.retireNotification(id);
      }
    };
    try {
      this.transaction(() => {
        const db = this.db;
        if (!db || ids.length <= 1) {
          retireSequential();
          return;
        }
        for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK) {
          const batch = ids.slice(offset, offset + SQL_IN_CHUNK);
          const placeholders = batch.map(() => "?").join(",");
          db.prepare(
            `UPDATE mailbox SET notified=1, envelope=CASE WHEN acked=1 THEN NULL ELSE envelope END, bytes=CASE WHEN acked=1 THEN 0 ELSE bytes END WHERE id IN (${placeholders})`,
          ).run(...batch);
          db.prepare(`DELETE FROM wake_rejections WHERE id IN (${placeholders})`).run(...batch);
        }
      });
    } catch {
      // Replay in order after rollback so a failed write preserves the valid prefix.
      retireSequential();
    }
  }
  rejectUnclassified(id: string): boolean {
    const sql = this.sql;
    return this.stored(() =>
      sql
        ? sql.get`INSERT INTO wake_rejections(id,attempts)
          SELECT id,1 FROM mailbox WHERE id=${id} AND notified=0 AND acked=0
          ON CONFLICT(id) DO UPDATE SET attempts=attempts+1 RETURNING attempts`?.["attempts"] ===
          PARK_AFTER
        : false,
    );
  }
  rearmNotifications(): void {
    this.stored(() => this.db?.exec("DELETE FROM wake_rejections"));
  }
  retireNotification(id: string): void {
    this.requireOpen();
    const sql = this.sql;
    if (sql) {
      this.stored(
        () =>
          sql.run`UPDATE mailbox SET notified=1, envelope=CASE WHEN acked=1 THEN NULL ELSE envelope END, bytes=CASE WHEN acked=1 THEN 0 ELSE bytes END WHERE id=${id}`,
      );
      this.stored(() => sql.run`DELETE FROM wake_rejections WHERE id=${id}`);
    }
  }
  private readPage(after: number, limit: number, notifications: true): NotificationPage;
  private readPage(after: number, limit: number, notifications: false): InboxPage;
  private readPage(after: number, limit: number, notifications: boolean): InboxPage {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > INBOX_COUNT
    ) {
      throw new Fault(400, "invalid_input", "Invalid mailbox page bounds.");
    }
    if (!this.sql) {
      return this.stored(() => {
        if (notifications) {
          return { messages: [], nextCursor: String(after), hasMore: false };
        }
        const messages: Envelope[] = [];
        let bytes = 0;
        let cursor = after;
        let hasMore = false;
        for (const entry of this.entries.values()) {
          if (entry.sequence <= after) {
            continue;
          }
          if (
            messages.length === limit ||
            (messages.length > 0 && bytes + entry.bytes > INBOX_BYTES)
          ) {
            hasMore = true;
            break;
          }
          messages.push({ from: entry.from, message: entry.message });
          bytes += entry.bytes;
          cursor = entry.sequence;
        }
        return { messages, nextCursor: String(cursor), hasMore };
      });
    }
    return this.stored(() => {
      const candidates = this.candidates(after, limit + 1, notifications);
      const messages: (Envelope & {
        readonly receivedAt?: number;
        readonly acknowledged?: boolean;
      })[] = [];
      let bytes = 0;
      let cursor = after;
      let hasMore = false;
      for (const candidate of candidates) {
        const row = indexRow(candidate);
        if (messages.length === limit || (messages.length > 0 && bytes + row.bytes > INBOX_BYTES)) {
          hasMore = true;
          break;
        }
        const payload = storedPayload(candidate, row.acked);
        if (payload.kind === "tombstone") {
          throw new Fault(507, "mailbox_storage_failed", "Mailbox page contains a tombstone.");
        }
        const { envelope } = payload;
        messages.push(
          notifications
            ? {
                ...envelope,
                receivedAt: row.receivedAt,
                acknowledged: payload.kind === "acked-notification",
              }
            : envelope,
        );
        bytes += row.bytes;
        cursor = row.sequence;
      }
      return { messages, nextCursor: String(cursor), hasMore };
    });
  }
  private candidates(after: number, limit: number, notifications: boolean) {
    if (this.sql) {
      const sql = this.sql;
      return notifications
        ? sql.iterate`SELECT sequence,bytes,receivedAt,acked,notified,envelope FROM mailbox WHERE notified=0 AND NOT EXISTS (SELECT 1 FROM wake_rejections r WHERE r.id = mailbox.id AND r.attempts>=${PARK_AFTER}) AND sequence>${after} ORDER BY sequence LIMIT ${limit}`
        : sql.iterate`SELECT sequence,bytes,receivedAt,acked,notified,envelope FROM mailbox WHERE acked=0 AND sequence>${after} ORDER BY sequence LIMIT ${limit}`;
    }
    return [];
  }
  status(volatileLosses: number): UnknownRecord {
    this.requireOpen();
    const sql = this.sql;
    const lostMessages = sql
      ? this.stored(() => sql.get`SELECT count FROM losses WHERE singleton=1`?.["count"])
      : volatileLosses;
    if (typeof lostMessages !== "number") {
      throw new Fault(507, "mailbox_storage_failed", "Stored loss counter is invalid.");
    }
    return {
      lostMessages,
      overflow: lostMessages > 0,
      storageError: this.persistent && lostMessages > 0,
    };
  }
  presence(): { readonly status: "idle" | "degraded" } {
    this.requireOpen();
    const db = this.db;
    if (!db) {
      return {
        status: this.entries.size < INBOX_COUNT && this.bytes < INBOX_BYTES ? "idle" : "degraded",
      };
    }
    return { status: this.phase.kind !== "degraded" ? "idle" : "degraded" };
  }
  close(): number {
    if (this.phase.kind === "closed") {
      return 0;
    }
    this.db?.close();
    const discarded = this.entries.size;
    this.entries.clear();
    this.bytes = 0;
    this.phase = { kind: "closed" };
    return discarded;
  }
}

function indexRow(row: unknown) {
  if (!isRecord(row)) {
    throw new Fault(507, "mailbox_storage_failed", "Stored mailbox index is invalid.");
  }
  const { sequence, bytes, receivedAt, acked } = row;
  if (
    typeof sequence !== "number" ||
    typeof bytes !== "number" ||
    typeof receivedAt !== "number" ||
    typeof acked !== "number"
  ) {
    throw new Fault(507, "mailbox_storage_failed", "Stored mailbox index is invalid.");
  }
  return { sequence, bytes, receivedAt, acked };
}
