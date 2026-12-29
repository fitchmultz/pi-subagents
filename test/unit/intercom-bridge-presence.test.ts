import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { PersistentPresence } from "../../src/pi-intercom/bridge-presence.ts";
import type { Identity } from "../../src/pi-intercom/bridge-config.ts";
import { waitFor } from "../support/native-readiness.ts";

const fingerprint256 = "a".repeat(64);
const expires = Date.now() + 600_000;

function proofFile(stateDir: string, value: unknown): string {
  const path = join(stateDir, `presence-${fingerprint256}.json`);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
}

nodeTest("presence restore applies current name and cwd from the proof fingerprint", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pib-presence-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  proofFile(stateDir, {
    fingerprint: fingerprint256,
    name: "old-name",
    cwd: "/old/project",
    expires,
  });
  const current: Identity = { fingerprint256, name: "current-name", cwd: "/current/project" };
  const restored: { identity: Identity; expires: number }[] = [];
  const connected: Identity[] = [];
  const presence = new PersistentPresence({
    stateDir,
    clients: () => new Map([[fingerprint256, current]]),
    restored: (identity, proofExpires) => restored.push({ identity, expires: proofExpires }),
    connect: async (identity) => {
      connected.push(identity);
    },
  });
  try {
    assert.deepEqual(restored, [{ identity: current, expires }]);
    presence.start();
    await waitFor(() => connected.length === 1, "restored presence connect");
    assert.deepEqual(connected, [current]);
  } finally {
    await presence.stop();
  }
});

nodeTest("presence restore keeps a valid registration when apply-time storage fails", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pib-presence-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  proofFile(stateDir, { fingerprint: fingerprint256, expires });
  const current: Identity = { fingerprint256, name: "bot", cwd: "/project" };
  let restored = 0;
  const connected: Identity[] = [];
  const presence = new PersistentPresence({
    stateDir,
    clients: () => new Map([[fingerprint256, current]]),
    restored: () => {
      restored++;
      throw new Error("mailbox storage unavailable");
    },
    connect: async (identity) => {
      connected.push(identity);
    },
  });
  try {
    assert.equal(restored, 1);
    presence.start();
    await waitFor(() => connected.length === 1, "retained presence retry");
    assert.deepEqual(connected, [current]);
  } finally {
    await presence.stop();
  }
});

nodeTest("presence restore ignores missing or invalid proofs without calling apply", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pib-presence-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  proofFile(stateDir, "not json");
  const current: Identity = { fingerprint256, name: "bot", cwd: "/project" };
  let restored = 0;
  let connected = 0;
  const presence = new PersistentPresence({
    stateDir,
    clients: () => new Map([[fingerprint256, current]]),
    restored: () => {
      restored++;
    },
    connect: async () => {
      connected++;
    },
  });
  try {
    assert.equal(restored, 0);
    presence.start();
    assert.equal(restored, 0);
    await presence.stop();
    assert.equal(connected, 0);
  } finally {
    await presence.stop();
  }
});
