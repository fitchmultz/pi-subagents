import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { trackRunActivity } from "../../src/agent/activity.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

await test("reports confirmed child stalls and recovery through the native count event", async () => {
  using root = fs.mkdtempDisposableSync(path.join(tmpdir(), "pi-child-stall-"));
  const base = path.join(root.path, "runs");
  const parent = await createNativeSessionFixture({ cwd: root.path, agentDir: root.path });
  const coordinator = new CompletionCoordinator(
    parent.pi,
    new BackgroundReporter(() => parent.context),
    () => assert.fail("headless"),
  );
  const binding = {
    base,
    context: parent.context,
    owner: parent.session.sessionManager.getSessionId(),
    agentDir: root.path,
    host: undefined,
  };
  const counts: unknown[] = [];
  parent.pi.events.on("pi-subagents:children-count", (payload) => counts.push(payload));
  const expected: unknown[] = [];
  async function expectCount(activeCount: number, stalledCount?: number) {
    expected.push(stalledCount === undefined ? { activeCount } : { activeCount, stalledCount });
    await waitFor(
      () => counts.length >= expected.length,
      `native child count ${JSON.stringify(expected.at(-1))}`,
    );
    assert.deepEqual(counts, expected);
  }

  const ok = fauxAssistantMessage("Child recovered");
  const failure = (errorMessage: string) =>
    fauxAssistantMessage([], { stopReason: "error", errorMessage });
  const incompleteRecovery = (cause: string) =>
    `Google Interactions ended with status "incomplete" after exhausting 10000 output tokens (5000 reasoning) without usable output. Retry the request. (Could not resume the incomplete response: ${cause})`;
  const cleanup: (() => Promise<void>)[] = [];
  async function child(id: string, attempts: number, identity: ReturnType<typeof ownIdentity>) {
    const dir = path.join(base, id);
    const launch = {
      ...usageLaunch(path.join(dir, "session.jsonl")),
      id,
      rootId: id,
      owner: binding.owner,
    };
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "actor.lock", "process.json"), { ...identity, token: id });
    write(path.join(dir, "admissions", `${id}.json`), {
      id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    const fixture = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      settings: { retry: { enabled: true, baseDelayMs: 1, maxRetries: attempts - 1 } },
    });
    const replies = Array.from({ length: attempts }, () =>
      Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>(),
    );
    fixture.faux.setResponses(
      replies.map(
        ({ promise }) =>
          () =>
            promise,
      ),
    );
    const tracking = trackRunActivity(base, launch, fixture.session);
    const done = fixture.session.prompt(`Run child ${id}`);
    cleanup.push(async () => {
      for (const reply of replies) {
        reply.resolve(ok);
      }
      try {
        await done;
      } finally {
        tracking.close();
        await fixture.dispose();
      }
    });
    return {
      ...fixture,
      done,
      marker: path.join(dir, "model-stalled"),
      reply: (attempt: number, response: typeof ok) => {
        const step = replies[attempt - 1];
        assert.ok(step);
        step.resolve(response);
      },
      publish: () =>
        write(path.join(dir, "result.json"), {
          id,
          owner: binding.owner,
          status: "completed",
          endedAt: Date.now(),
        }),
    };
  }

  // macOS verifies the detached process birth before treating a claim as live.
  const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(actor, "exit");
  try {
    await once(actor, "spawn");
    assert.ok(actor.pid !== undefined);
    const identity = ownIdentity(actor.pid);
    assert.notEqual(identity.identity, "unverified");
    const a = await child("a", 6, identity);
    const b = await child("b", 7, identity);
    coordinator.start(binding);
    await expectCount(2);
    await waitFor(
      () => a.faux.state.callCount === 1 && b.faux.state.callCount === 1,
      "held model requests",
    );
    assert.deepEqual(counts, [{ activeCount: 2 }]);

    a.reply(1, failure("WebSocket idle timeout after 300000ms"));
    await expectCount(2, 1);
    await waitFor(() => a.faux.state.callCount === 2, "retry without output from child a");
    const bodyTimeout = "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)";
    const headerTimeout =
      "Unexpected HTTP client error: Error: Google Interactions response headers timed out after 350ms";
    const connectTimeout =
      "fetch failed: Connect Timeout Error (attempted address: generativelanguage.googleapis.com:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";
    b.reply(1, failure(bodyTimeout));
    await expectCount(2, 2);
    assert.equal(fs.readFileSync(a.marker, "utf8"), "");
    assert.equal(fs.readFileSync(b.marker, "utf8"), "");

    const deadlines = [
      headerTimeout,
      "WebSocket connect timeout after 350ms: This operation was aborted (20)",
      incompleteRecovery(headerTimeout),
      connectTimeout,
      incompleteRecovery(`Unable to make request: TypeError: ${connectTimeout}`),
    ];
    for (const [index, error] of deadlines.entries()) {
      b.reply(index + 2, failure(error));
      await waitFor(() => b.faux.state.callCount === index + 3, `retry after ${error}`);
      assert.ok(fs.existsSync(b.marker), error);
    }

    let markerDuringOutput: boolean | undefined;
    const unsubscribe = b.session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        markerDuringOutput ??= fs.existsSync(b.marker);
      }
    });
    b.reply(7, ok);
    await b.done;
    unsubscribe();
    assert.equal(markerDuringOutput, false);
    await expectCount(2, 1);
    const failures = [
      "504 504 Gateway Time-out",
      "Request timed out.: This operation was aborted (20)",
      incompleteRecovery('503: {"message":"Service unavailable"}'),
      incompleteRecovery(bodyTimeout),
    ];
    for (const [index, error] of failures.entries()) {
      a.reply(index + 2, failure(error));
      await waitFor(() => a.faux.state.callCount === index + 3, `retry after ${error}`);
      assert.equal(fs.existsSync(a.marker), true, "no model progress during successive errors");
    }
    coordinator.close();
    assert.deepEqual(counts, expected);
    coordinator.start(binding);
    await expectCount(2, 1);

    const abort = a.session.abort();
    a.reply(6, ok);
    await abort;
    await a.done;
    await expectCount(2);

    a.publish();
    await expectCount(1);
    b.publish();
    await expectCount(0);
  } finally {
    coordinator.close();
    try {
      for (const dispose of cleanup) {
        await dispose();
      }
    } finally {
      actor.stdin.end();
      await exited;
      await parent.dispose();
    }
  }
});
