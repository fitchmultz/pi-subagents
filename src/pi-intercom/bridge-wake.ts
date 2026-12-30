import { hash } from "node:crypto";
import { log } from "./bridge-protocol.ts";
import { Mailbox, type MailboxLease, type PendingNotification } from "./bridge-mailbox.ts";
import type { Identity } from "./bridge-config.ts";
import { wakeRejection } from "./bridge-wake-response.ts";
import { WakeState } from "./bridge-wake-state.ts";

interface Delivery {
  readonly identity: Identity;
  lease: MailboxLease;
  rearmPending: boolean;
  retryAt?: number | undefined;
  readonly expires: number;
  readonly bucket: string;
  readonly credential: string;
  readonly controller: AbortController;
}
interface Candidate {
  readonly delivery: Delivery;
  readonly entry: PendingNotification;
}

type DeliveryPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "scheduled"; readonly timer: NodeJS.Timeout }
  | { readonly kind: "running" | "running-dirty"; readonly task: Promise<void> }
  | { readonly kind: "stopped"; readonly task: Promise<void> };

const NO_WAKE_PREFIX =
  /^\s*(?:(?:[-*+]|\d+[.)]|>)\s+)?[*_~]*\[?(?:ACK|DUP-ACK|FYI|NOTE|RECEIPT|NOWAKE)[*_~]*(?:\]|:|\s|$)/i;
const ACTIONABLE_REQUEST = /\?(?=\s|$)|\bplease\b|\bcan you\b/i;

function actionable(entry: PendingNotification): boolean {
  if (entry.acknowledged) {
    return false;
  }
  const text = entry.message.content.text;
  return !NO_WAKE_PREFIX.test(text) || ACTIONABLE_REQUEST.test(text);
}

/** Mailbox commits and durable retry/quota deadlines drive wakes; there is no intake scan timer. */
export class WakeDeliveries {
  private readonly stateDir: string | undefined;
  private readonly state?: WakeState | undefined;
  private readonly allowed: (identity: Identity) => boolean;
  private readonly acquireMailbox: (fingerprint: string, notifications: boolean) => MailboxLease;
  private readonly deliveries = new Map<string, Delivery>();
  private readonly controller = new AbortController();
  private phase: DeliveryPhase = { kind: "idle" };
  private storageBackoff = 15000;
  private storageDeadline = 0;
  private generation = 0;

  constructor(
    stateDir: string | undefined,
    allowed: (identity: Identity) => boolean,
    acquireMailbox?: (fingerprint: string, notifications: boolean) => MailboxLease,
  ) {
    this.stateDir = stateDir;
    this.allowed = allowed;
    this.acquireMailbox =
      acquireMailbox ??
      ((fingerprint, notifications) => {
        const mailbox = new Mailbox(stateDir, fingerprint, notifications);
        return { mailbox, release: () => mailbox.close() };
      });
    // Initialize before any presence proof/mailbox is created, so genuinely fresh installs start now.
    this.state = stateDir === undefined ? undefined : new WakeState(stateDir);
  }

  session(identity: Identity, expires: number): void {
    if (!identity.wake || this.stateDir === undefined) {
      return;
    }
    const current = this.deliveries.get(identity.fingerprint256);
    if (current) {
      if (!current.lease.mailbox.isReusable) {
        // Replace only storage. In-flight posts and reservations still belong to this delivery.
        const previous = current.lease;
        current.lease = this.acquireMailbox(identity.fingerprint256, true);
        previous.release();
        current.retryAt = undefined;
        this.changed("membership-change");
      }
      return;
    }
    this.deliveries.set(identity.fingerprint256, {
      identity,
      expires,
      bucket: hash("sha256", identity.wake.url),
      credential: hash(
        "sha256",
        JSON.stringify([identity.wake.url, identity.fingerprint256, identity.wake.key]),
      ),
      lease: this.acquireMailbox(identity.fingerprint256, true),
      rearmPending: false,
      controller: new AbortController(),
    });
    // Startup restores every certificate proof synchronously before the scheduled reconciliation.
    // An empty first fingerprint must not clear another retained fingerprint's durable cold batch.
    this.changed("membership-change");
  }

  changed(event: "membership-change" | "mailbox-commit"): void {
    if (this.controller.signal.aborted) {
      return;
    }
    try {
      // ACK may be followed by fresh mail before the event timer runs. Clear completed batches now
      // so a new obligation does not inherit a completed batch's uncertainty/backoff.
      if (event === "mailbox-commit" && this.storageDeadline <= Date.now()) {
        this.reconcile();
      }
    } catch {
      // The scheduled storage recovery fails closed; never let an event bypass durable admission.
    }
    const phase = this.phase;
    switch (phase.kind) {
      case "running":
        this.phase = { kind: "running-dirty", task: phase.task };
        return;
      case "running-dirty":
      case "stopped":
        return;
      case "idle":
      case "scheduled":
        this.schedule(Math.max(Date.now(), this.storageDeadline));
    }
  }

  private reconcile(): void {
    for (const [key, candidate] of this.groups().buckets) {
      if (candidate) {
        this.state?.deadline(key);
      } else {
        this.state?.retire(key);
      }
    }
  }

  private schedule(deadline: number): void {
    if (this.phase.kind === "scheduled") {
      clearTimeout(this.phase.timer);
    }
    const timer = setTimeout(
      () => this.startDelivery(),
      Math.max(0, Math.min(deadline - Date.now(), 0x7fffffff)),
    );
    this.phase = { kind: "scheduled", timer };
  }

  private startDelivery(): void {
    let next = Infinity;
    const task = this.deliver()
      .then(({ next: due, retry, retryAt }) => {
        next = due;
        if (!retry && retryAt === 0) {
          this.storageBackoff = 15000;
        }
        this.storageDeadline = 0;
        return;
      })
      .catch(() => {
        log("wake_delivery", { result: "storage_unavailable" });
        next = Date.now() + this.storageBackoff;
        this.storageDeadline = next;
        this.storageBackoff = Math.min(this.storageBackoff * 2, 300000);
      })
      .finally(() => {
        if (this.phase.kind === "stopped") {
          return;
        }
        const dirty = this.phase.kind === "running-dirty";
        this.phase = { kind: "idle" };
        if (dirty || Number.isFinite(next)) {
          this.schedule(dirty ? Math.max(Date.now(), this.storageDeadline) : next);
        }
      });
    this.phase = { kind: "running", task };
  }

  private authorized(delivery: Delivery): boolean {
    return (
      !this.controller.signal.aborted &&
      this.deliveries.get(delivery.identity.fingerprint256) === delivery &&
      this.allowed(delivery.identity) &&
      delivery.expires > Date.now()
    );
  }

  private select(
    buckets: Map<string, Candidate | undefined>,
    delivery: Delivery,
    entry: PendingNotification | undefined,
  ): void {
    const key = delivery.bucket;
    const previous = buckets.get(key);
    if (
      !buckets.has(key) ||
      (entry && (!previous || entry.receivedAt < previous.entry.receivedAt))
    ) {
      buckets.set(key, entry ? { delivery, entry } : undefined);
    }
  }
  private groups() {
    const buckets = new Map<string, Candidate | undefined>();
    const unreadable = new Set<string>();
    let retryAt = Infinity;
    let failed = false;
    for (const delivery of this.deliveries.values()) {
      if (!this.authorized(delivery)) {
        continue;
      }
      const key = delivery.bucket;
      if (this.state?.held(key, delivery.credential) === true) {
        continue;
      }
      if (delivery.retryAt !== undefined && delivery.retryAt > Date.now()) {
        retryAt = Math.min(retryAt, delivery.retryAt);
        unreadable.add(key);
        continue;
      }
      try {
        if (delivery.rearmPending) {
          delivery.lease.mailbox.rearmNotifications();
          delivery.rearmPending = false;
        }
        const entry = delivery.lease.mailbox.nextNotification(actionable);
        delivery.retryAt = undefined;
        this.select(buckets, delivery, entry);
      } catch {
        // A missing read isn't proof that this endpoint's whole batch was acknowledged.
        failed = true;
        delivery.retryAt = Date.now() + this.storageBackoff;
        retryAt = Math.min(retryAt, delivery.retryAt);
        unreadable.add(key);
        log("wake_delivery", { name: delivery.identity.name, result: "mailbox_unavailable" });
      }
    }
    for (const key of unreadable) {
      if (!buckets.get(key)) {
        buckets.delete(key);
      }
    }
    if (failed) {
      this.storageBackoff = Math.min(this.storageBackoff * 2, 300000);
    }
    return {
      buckets,
      retry: failed,
      retryAt: Number.isFinite(retryAt) ? retryAt : 0,
    };
  }

  private async deliver(): Promise<{
    readonly next: number;
    readonly retry: boolean;
    readonly retryAt: number;
  }> {
    const state = this.state;
    let next = Infinity;
    if (!state) {
      return { next, retry: false, retryAt: 0 };
    }
    // ACK can remove the final candidate while its failed completion write still needs recovery.
    state.retrySettlement();
    const { buckets, retry, retryAt } = this.groups();
    if (retryAt > 0) {
      next = retryAt;
    }
    for (const [key, candidate] of buckets) {
      if (!candidate) {
        state.retire(key);
        continue;
      }
      const due = state.deadline(key);
      if (due > Date.now()) {
        next = Math.min(next, due);
        continue;
      }
      const reservation = state.reserve(key, candidate.delivery.credential);
      if (reservation.kind === "deferred") {
        next = Math.min(next, reservation.until);
        continue;
      }
      // ponytail: two cold Macs can each admit one wake. Literal cross-Mac single admission
      // requires a neutral quota authority governing every writer, not a URL hash or HTTP 2xx.
      await reservation.post(() => this.post(candidate, state));
      // Re-read ACKs and all groups after transport I/O; a snapshot must not wake already consumed mail.
      const deliveryRetryAt = candidate.delivery.retryAt;
      return {
        next: Date.now(),
        retry: retry || deliveryRetryAt !== undefined,
        retryAt:
          deliveryRetryAt !== undefined
            ? Math.min(retryAt > 0 ? retryAt : Infinity, deliveryRetryAt)
            : retryAt,
      };
    }
    return { next, retry, retryAt };
  }

  private mailboxUnavailable(delivery: Delivery): "retry" {
    delivery.retryAt = Date.now() + this.storageBackoff;
    this.storageBackoff = Math.min(this.storageBackoff * 2, 300000);
    log("wake_delivery", { name: delivery.identity.name, result: "mailbox_unavailable" });
    return "retry";
  }

  private apply(
    candidate: Candidate,
    state: WakeState,
    rejection: Awaited<ReturnType<typeof wakeRejection>>,
  ): "held" | "retry" | "retired" | "parked_unclassified" {
    const { delivery, entry } = candidate;
    const { scope } = rejection;
    switch (scope) {
      case "transient":
        return "retry";
      case "unclassified": {
        let parked: boolean;
        try {
          parked = delivery.lease.mailbox.rejectUnclassified(entry.message.id);
        } catch {
          return this.mailboxUnavailable(delivery);
        }
        if (!parked) {
          return "retry";
        }
        state.retire(delivery.bucket);
        return "parked_unclassified";
      }
      case "message":
        try {
          delivery.lease.mailbox.retireNotification(entry.message.id);
        } catch {
          return this.mailboxUnavailable(delivery);
        }
        state.retire(delivery.bucket);
        return "retired";
      case "receiver":
      case "credential":
        state.hold(scope === "receiver" ? delivery.bucket : delivery.credential);
        state.retire(delivery.bucket);
        return "held";
    }
  }

  private async post(candidate: Candidate, state: WakeState): Promise<void> {
    const { delivery, entry } = candidate;
    const generation = this.generation;
    const policy = delivery.identity.wake;
    if (!policy || !this.authorized(delivery)) {
      return;
    }
    const fields = { name: delivery.identity.name, messageId: entry.message.id };
    let response: Response;
    try {
      response = await fetch(policy.url, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${policy.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: entry.from.name ?? entry.from.id,
          from_id: entry.from.id,
          to: delivery.identity.name,
          message_id: entry.message.id,
          ask_id: null,
          text: entry.message.content.text,
        }),
        signal: AbortSignal.any([
          this.controller.signal,
          delivery.controller.signal,
          AbortSignal.timeout(10000),
        ]),
      });
    } catch {
      if (!this.controller.signal.aborted) {
        log("wake_delivery", {
          ...fields,
          result: "transport_unconfirmed",
          disposition: "retry",
          scope: "transient",
        });
      }
      return;
    }
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      log("wake_delivery", { ...fields, result: "accepted", status: response.status });
      return;
    }
    const rejection = await wakeRejection(response, policy.url);
    const disposition = this.rejectCurrent(candidate, state, rejection, generation);
    log("wake_delivery", {
      ...fields,
      result: "http_rejected",
      status: response.status,
      ...rejection,
      disposition,
    });
  }

  private rejectCurrent(
    candidate: Candidate,
    state: WakeState,
    rejection: Awaited<ReturnType<typeof wakeRejection>>,
    generation: number,
  ) {
    const { delivery } = candidate;
    if (!this.authorized(delivery)) {
      return "superseded";
    }
    if (rejection.retryAfterMs !== undefined) {
      state.defer(delivery.bucket, rejection.retryAfterMs);
    }
    return generation === this.generation ? this.apply(candidate, state, rejection) : "superseded";
  }

  drop(fp: string): void {
    const delivery = this.deliveries.get(fp);
    this.deliveries.delete(fp);
    delivery?.controller.abort();
    delivery?.lease.release();
    // Membership removal alone is not an ACK. Reload restores proof-backed replacements first.
    this.changed("membership-change");
  }

  rearm(): void {
    this.state?.rearm();
    this.generation++;
    for (const delivery of this.deliveries.values()) {
      delivery.rearmPending = true;
    }
    this.changed("mailbox-commit");
  }

  reload(): void {
    for (const [fp, delivery] of this.deliveries) {
      if (!this.allowed(delivery.identity)) {
        this.drop(fp);
      }
    }
    this.changed("membership-change");
  }

  stop(): Promise<void> {
    const phase = this.phase;
    if (phase.kind === "stopped") {
      return phase.task;
    }
    if (phase.kind === "scheduled") {
      clearTimeout(phase.timer);
    }
    const running =
      phase.kind === "running" || phase.kind === "running-dirty" ? phase.task : undefined;
    const task = Promise.resolve(running).then(() => {
      for (const delivery of this.deliveries.values()) {
        delivery.lease.release();
      }
      this.deliveries.clear();
      this.state?.close();
      return;
    });
    this.phase = { kind: "stopped", task };
    this.controller.abort();
    return task;
  }
}
