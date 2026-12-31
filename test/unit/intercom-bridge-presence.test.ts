import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { PersistentPresence } from "../../src/pi-intercom/bridge-presence.ts";
import type { Identity } from "../../src/pi-intercom/bridge-config.ts";
import { waitFor } from "../support/native-readiness.ts";
import { makePrivateDir } from "../support/intercom-bridge-improvements.ts";

const fingerprint256 = "a".repeat(64);

function proofFile(stateDir: string, value: object | string | Buffer): void {
  const path = join(stateDir, `presence-${fingerprint256}.json`);
  writeFileSync(
    path,
    typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value),
    { mode: 0o600 },
  );
}

nodeTest("presence restore applies current name and cwd from the proof fingerprint", async (t) => {
  const stateDir = makePrivateDir(t, "pib-presence-");
  const expires = Date.now() + 600_000;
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
  const stateDir = makePrivateDir(t, "pib-presence-");
  proofFile(stateDir, { fingerprint: fingerprint256, expires: Date.now() + 600_000 });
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

for (const invalid of ["missing", "invalid JSON", "invalid UTF-8"] as const) {
  nodeTest(`presence restore does not apply a ${invalid} proof`, async (t) => {
    const stateDir = makePrivateDir(t, "pib-presence-");
    if (invalid === "invalid JSON") {
      proofFile(stateDir, "not json");
    } else if (invalid === "invalid UTF-8") {
      // This would be accepted if the decoder silently inserted replacement characters.
      proofFile(
        stateDir,
        Buffer.concat([
          Buffer.from(
            `{"fingerprint":"${fingerprint256}","expires":${Date.now() + 600_000},"name":"`,
          ),
          Buffer.from([0xff, 0xfe]),
          Buffer.from('"}'),
        ]),
      );
    }
    const identity: Identity = { fingerprint256, name: "bot", cwd: stateDir };
    const restored = t.mock.fn();
    const presence = new PersistentPresence({
      stateDir,
      clients: () => new Map([[fingerprint256, identity]]),
      restored,
      connect: () => Promise.resolve(),
    });
    try {
      assert.equal(restored.mock.callCount(), 0);
    } finally {
      await presence.stop();
    }
  });
}
