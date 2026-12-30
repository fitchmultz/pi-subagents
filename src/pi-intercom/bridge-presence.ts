import { join } from "node:path";
import { isRecord } from "../shared/unknown.ts";
import type { Identity } from "./bridge-config.ts";
import { readBridgeFile, writeBridgeJson } from "./bridge-files.ts";
import { log } from "./bridge-protocol.ts";

interface Registration {
  identity: Identity;
  readonly expires: number;
  retryMs: number;
  timer?: NodeJS.Timeout | undefined;
}

interface PresenceOwner {
  readonly stateDir: string;
  readonly clients: () => ReadonlyMap<string, Identity>;
  readonly connect: (identity: Identity, expires: number) => Promise<void>;
  readonly restored: (identity: Identity, expires: number) => void;
}

export class PersistentPresence {
  private readonly registrations = new Map<string, Registration>();
  private readonly owner: PresenceOwner;
  private attempts = Promise.resolve();
  private started = false;
  private stopped = false;

  constructor(owner: PresenceOwner) {
    this.owner = owner;
    this.restoreAll();
  }

  restoreAll(): void {
    const restored = new Set<string>();
    for (const identity of this.owner.clients().values()) {
      if (this.restore(identity)) {
        restored.add(identity.fingerprint256);
      }
    }
    for (const [fp, registration] of this.registrations) {
      if (!restored.has(fp)) {
        clearTimeout(registration.timer);
        this.registrations.delete(fp);
      }
    }
  }

  private path(fingerprint: string): string {
    return join(this.owner.stateDir, `presence-${fingerprint}.json`);
  }

  private proof(identity: Identity): number | undefined {
    try {
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readBridgeFile(this.path(identity.fingerprint256), true, 8192),
        ),
      );
      if (
        isRecord(value) &&
        value["fingerprint"] === identity.fingerprint256 &&
        typeof value["expires"] === "number" &&
        Number.isFinite(value["expires"]) &&
        value["expires"] > Date.now()
      ) {
        return value["expires"];
      }
    } catch {
      // An absent/invalid saved registration never grants a certificate identity.
    }
    return undefined;
  }

  private restore(identity: Identity): boolean {
    const expires = this.proof(identity);
    if (expires === undefined) {
      return false;
    }
    try {
      this.owner.restored(identity, expires);
    } catch {
      log("presence_restore", { name: identity.name, result: "storage_failed" });
    }
    this.register(identity, expires);
    return true;
  }

  private matching(identity: Identity, expires: number): Registration | undefined {
    const previous = this.registrations.get(identity.fingerprint256);
    if (
      previous?.identity.name === identity.name &&
      previous.identity.cwd === identity.cwd &&
      previous.expires === expires
    ) {
      return previous;
    }
    return undefined;
  }

  authenticated(identity: Identity, expires: number): void {
    if (this.matching(identity, expires)) {
      return;
    }
    writeBridgeJson(this.path(identity.fingerprint256), {
      fingerprint: identity.fingerprint256,
      name: identity.name,
      cwd: identity.cwd,
      expires,
    });
    this.register(identity, expires);
  }

  private register(identity: Identity, expires: number): void {
    const previous = this.matching(identity, expires);
    if (previous !== undefined) {
      previous.identity = identity;
      return;
    }
    clearTimeout(this.registrations.get(identity.fingerprint256)?.timer);
    const registration: Registration = { identity, expires, retryMs: 1000 };
    this.registrations.set(identity.fingerprint256, registration);
    if (this.started) {
      this.schedule(identity.fingerprint256);
    }
  }

  start(): void {
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;
    for (const fp of this.registrations.keys()) {
      this.schedule(fp);
    }
  }

  retired(fingerprint: string): void {
    this.schedule(fingerprint, true);
  }

  private schedule(fp: string, retry = false): void {
    const registration = this.registrations.get(fp);
    if (this.stopped || !registration || registration.timer !== undefined) {
      return;
    }
    const { expires } = registration;
    const remaining = expires - Date.now();
    if (remaining <= 0) {
      this.registrations.delete(fp);
      return;
    }
    const delay = retry ? registration.retryMs : 0;
    if (retry) {
      registration.retryMs = Math.min(15000, delay * 2);
    }
    registration.timer = setTimeout(
      () => {
        // Restoring several pins must not launch competing broker processes.
        this.attempts = this.attempts.then(() => this.connect(fp, registration));
      },
      Math.min(delay, remaining),
    );
  }

  private async connect(fp: string, scheduled: Readonly<Registration>): Promise<void> {
    const registration = this.registrations.get(fp);
    if (registration !== scheduled) {
      return;
    }
    registration.timer = undefined;
    if (registration.expires <= Date.now()) {
      this.registrations.delete(fp);
      return;
    }
    try {
      await this.owner.connect(registration.identity, registration.expires);
      registration.retryMs = 1000;
    } catch {
      if (this.registrations.get(fp) === registration) {
        log("presence_retry", { name: registration.identity.name, result: "broker_unavailable" });
        this.retired(fp);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const registration of this.registrations.values()) {
      clearTimeout(registration.timer);
    }
    this.registrations.clear();
    await this.attempts;
  }
}
