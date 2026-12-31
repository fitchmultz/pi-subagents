import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { it as nodeIt } from "node:test";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { InboundJournal } from "../../src/pi-intercom/inbound-journal.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeIt("InboundJournal keeps active entries separate from retired replay tombstones", async (t) => {
  const cwd = testDirectory(t, "ps-journal-bounds-");
  let journal: InboundJournal | undefined;
  const native = await createNativeSessionFixture({
    cwd,
    agentDir: getPiAgentDir(),
    configure: (pi) => {
      journal = new InboundJournal(pi, { currentSessionId: "sess-1", live: () => null });
    },
  });
  t.after(async () => {
    await native.dispose();
  });
  assert.ok(journal !== undefined);
  const from: SessionInfo = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
  const makeEntry = (id: string) => ({
    from,
    message: {
      id,
      from: from.id,
      to: "pi-self",
      timestamp: 1,
      content: { text: id },
    },
    bodyText: id,
  });

  journal.remember(makeEntry("active-1"), "queued");
  journal.remember(makeEntry("active-2"), "native");
  for (let i = 0; i < 4500; i += 1) {
    journal.consume(`retired-${i}`);
  }

  assert.equal(journal.size, 2);
  assert.equal(journal.entries().length, 2);
  assert.equal(journal.queued().length, 1);
  assert.equal(
    journal.owns(makeEntry("retired-4499")),
    false,
    "recent retired ID stays tombstoned",
  );
  assert.equal(
    journal.owns(makeEntry("retired-0")),
    false,
    "earlier retired IDs remain tombstoned for the session replay guard",
  );
});
