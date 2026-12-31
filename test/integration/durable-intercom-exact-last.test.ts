import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { numberValue, record, records, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";

const { fixtureClient, makeSession, fauxAssistantMessage } = await createNativeIntercomReplay();

async function readPage({
  to,
  exact,
  entryId,
  offset,
  limit,
}: {
  to: string;
  exact?: boolean;
  entryId?: string;
  offset?: number;
  limit?: number;
}) {
  const page = await fixtureClient.last(exact === true ? { to, exact } : to, {
    entryId,
    offset,
    limit,
  });
  if ("error" in page) {
    return { error: page.error };
  }
  return {
    session: { id: page.session.id },
    entryId: page.entryId,
    text: page.text,
    offset: page.offset,
    totalLength: page.totalLength,
    ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
  };
}

nodeTest(
  "external last can bind a page to a native peer even when a fork copies its entry",
  async (t) => {
    const writer = await makeSession(t, "durable-page-writer");
    writer.faux.setResponses([fauxAssistantMessage("A😀B")]);
    await writer.session.prompt("Write the paged reply");
    const { id } = await registeredSession(
      fixtureClient,
      writer.session.sessionManager.getSessionId(),
    );
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("History reads must not send a message"),
        last: readPage,
        lastBatch: async (input) => ({
          results: await Promise.all(
            input.to.map(async (to) => {
              const page = await readPage({ ...input, to });
              return { to, ok: !("error" in page), ...page };
            }),
          ),
        }),
      },
    });
    const last = (args: object) =>
      h.execution("intercom", { action: "last", external: true, ...args });
    const first = await last({ to: "durable-page-writer", limit: 3 });
    const entryId = text(first.output["entryId"]);
    assert.equal(record(first.output["session"])["id"], id);
    const next = { to: id, entryId, offset: numberValue(first.details["nextOffset"]), limit: 1 };
    assert.equal((await last(next)).output["text"], "B");

    assert.equal((await writer.runtime.fork(entryId, { position: "at" })).cancelled, false);
    const fork = writer.runtime.session;
    fork.setSessionName(id);
    const replacement = await registeredSession(fixtureClient, fork.sessionManager.getSessionId());
    assert.notEqual(replacement.id, id);
    await waitFor(async () => {
      const roster = await fixtureClient.listSessions();
      return (
        !roster.some((row) => row.id === id) &&
        roster.some((row) => row.id === replacement.id && row.name === id)
      );
    }, "the old ID is now only the replacement's display name");

    const unpinned = await last(next);
    assert.equal(record(unpinned.output["session"])["id"], replacement.id);
    assert.equal(unpinned.output["entryId"], entryId);
    assert.equal(unpinned.output["text"], "B");
    await t.test("scalar exact rejects a departed ID and reads a live ID", async () => {
      const departed = await last({ ...next, exact: true });
      assert.equal(departed.isError, true);
      assert.equal(departed.output["error"], "Session not found");
      const page = await last({ ...next, to: replacement.id, exact: true });
      assert.equal(record(page.output["session"])["id"], replacement.id);
      assert.equal(page.output["text"], "B");
    });
    await t.test("batch exact does not retarget the departed ID", async () => {
      const batch = await last({
        to: [id, replacement.id],
        exact: true,
        offset: next.offset,
        limit: 1,
      });
      const [departed, live] = records(batch.output["results"]);
      assert.deepEqual(departed, { to: id, ok: false, error: "Session not found" });
      assert.equal(record(live?.["session"])["id"], replacement.id);
      assert.equal(live?.["text"], "B");
    });
    await t.test("explicit false retains name fallback", async () => {
      const page = await last({ ...next, exact: false });
      assert.deepEqual(page.output, unpinned.output);
      assert.deepEqual(page.details, unpinned.details);
    });
  },
);
