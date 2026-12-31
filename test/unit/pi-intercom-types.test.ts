import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { sendPacket } from "../../src/pi-intercom/broker/client-send.ts";
import { isLastMessageResult } from "../../src/pi-intercom/broker/last.ts";
import { parseBrokerTarget } from "../../src/pi-intercom/broker/targets.ts";
import { getSanitizedAssistantError, previewText } from "../../src/pi-intercom/message-format.ts";
import {
  isAttachment,
  isMessage,
  isSessionRegistration,
  normalizeMessage,
  normalizeSessionInfo,
} from "../../src/pi-intercom/types.ts";
import { MAX_TURN_ERROR_LENGTH, MAX_WORKING_ON_LENGTH } from "../../src/pi-intercom/validation.ts";

const message = { id: "m1", timestamp: 1, content: { text: "hello" } };

nodeIt("previews repair lone surrogates before preserving or truncating text", () => {
  assert.equal(previewText(" \ud800 text\udc00 "), "� text�");
  assert.equal(previewText("\udc00ab😀tail", 5), "�ab…");
});

nodeDescribe("pi-intercom wire validation", () => {
  nodeIt("keeps resolved IDs out of older brokers' name lookup", () => {
    const send = { to: "original-peer", messageId: "m1", options: { text: "hello" } };
    const { message: _exact, ...exact } = sendPacket({ ...send, exact: true });
    assert.deepEqual(exact, { type: "send", toId: "original-peer" });
    const { message: _ordinary, ...ordinary } = sendPacket(send);
    assert.deepEqual(ordinary, { type: "send", to: "original-peer" });
    assert.equal(parseBrokerTarget({ to: "another-peer", toId: "original-peer" }), undefined);
  });

  nodeIt("accepts the current session registration shape", () => {
    assert.equal(
      isSessionRegistration({
        cwd: "/repo",
        model: "model",
        projectId: "a".repeat(64),
        gitRepo: "pi-subagents",
        gitBranch: "feat/psa-203",
        workingOn: "PSA-203 session visibility",
        startedAt: 1,
        lastSeen: 1,
        lastIntercomActivity: 2,
        lastTurnError: "401 Unauthorized",
        activeSubagents: 2,
        activeBackgroundJobs: 0,
      }),
      true,
    );
    assert.equal(
      normalizeSessionInfo({
        id: "session-1",
        cwd: "/repo",
        model: "model",
        startedAt: 1_700_000_000_000,
      })?.startedAt,
      1_700_000_000_000,
    );
    assert.equal(isSessionRegistration({ cwd: "/repo", model: 1 }), false);
    assert.equal(
      isSessionRegistration({ cwd: "/repo", model: "model", projectId: "not-a-project-id" }),
      false,
    );
    assert.equal(
      normalizeSessionInfo({
        id: "session-1",
        cwd: "/repo",
        model: "model",
        projectId: "malformed",
      }),
      null,
    );
    assert.equal(isSessionRegistration({ cwd: "/repo", model: "model", startedAt: "1" }), false);
  });

  nodeIt("accepts native sender metadata only for a remote command peer", () => {
    const base = { id: "remote-command", cwd: "/repo", model: "remote-cli" };
    assert.deepEqual(normalizeSessionInfo({ ...base, nativeSender: true }), {
      ...base,
      nativeSender: true,
    });
    assert.equal(normalizeSessionInfo({ ...base, nativeSender: false }), null);
    assert.equal(
      normalizeSessionInfo({ ...base, model: "remote-bridge", nativeSender: true }),
      null,
    );
  });

  nodeIt("rejects control characters and non-finite numbers", () => {
    assert.equal(isMessage({ ...message, id: "m\n1" }), false);
    assert.equal(isMessage({ ...message, timestamp: Number.NaN }), false);
    assert.equal(isMessage({ ...message, content: { text: "bad\u0000text" } }), false);
    assert.equal(isAttachment({ type: "file", name: "bad\nname", content: "ok" }), false);
  });

  nodeIt("validates and preserves returnAddress during normalization", () => {
    const notice = { ...message, returnAddress: "grok-bot-fitch-os" };
    assert.equal(isMessage(notice), true);
    for (const returnAddress of ["", "grok-bot@desk", "grok-bot\nreply", " grok-bot", 1]) {
      assert.equal(isMessage({ ...notice, returnAddress }), false);
    }
    assert.deepEqual(normalizeMessage(notice), notice);
  });

  nodeIt("rejects invalid session counters and labels", () => {
    const session = { cwd: "/tmp", model: "test" };
    const claim = { ...session, workingOn: "valid task" };
    assert.equal(isSessionRegistration({ ...claim, workingOnUpdatedAt: 1_700_000_000_000 }), true);
    for (const invalid of [
      { lastSeen: Number.POSITIVE_INFINITY },
      { startedAt: Number.NaN },
      { model: "bad\nmodel" },
      { lastTurnError: "" },
      { lastTurnError: "bad\nline" },
      { lastTurnError: "x".repeat(MAX_TURN_ERROR_LENGTH + 1) },
      { gitRepo: "" },
      { gitRepo: "bad\nrepo" },
      { gitBranch: "" },
      { gitBranch: "bad\nbranch" },
      { workingOn: "" },
      { workingOn: "bad\nline" },
      { workingOn: "x".repeat(MAX_WORKING_ON_LENGTH + 1) },
      { workingOn: claim.workingOn, workingOnUpdatedAt: Number.NaN },
      { workingOn: claim.workingOn, workingOnUpdatedAt: "not-a-number" },
    ]) {
      assert.equal(
        isSessionRegistration({ ...session, ...invalid }),
        false,
        JSON.stringify(invalid),
      );
    }
    for (const field of ["activeSubagents", "activeBackgroundJobs"] as const) {
      for (const valid of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
        assert.equal(
          isSessionRegistration({ ...session, [field]: valid }),
          true,
          `${field}=${valid}`,
        );
        assert.equal(
          normalizeSessionInfo({ id: "s1", ...session, [field]: valid })?.[field],
          valid,
          `normalize ${field}=${valid}`,
        );
      }
      for (const invalid of [
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        null,
        "1",
        true,
      ]) {
        assert.equal(
          isSessionRegistration({ ...session, [field]: invalid }),
          false,
          `${field}=${String(invalid)}`,
        );
        assert.equal(
          normalizeSessionInfo({ id: "s1", ...session, [field]: invalid }),
          null,
          `normalize ${field}=${String(invalid)}`,
        );
      }
    }
  });

  nodeIt(
    "sanitizes assistant turn errors and validates latestTurnError on last-message results",
    () => {
      assert.equal(
        getSanitizedAssistantError({
          role: "assistant",
          stopReason: "error",
          errorMessage: "  2009\n\tUnauthorized\u001b[31m  ",
        }),
        "2009 Unauthorized [31m",
      );
      assert.equal(
        getSanitizedAssistantError({
          role: "assistant",
          stopReason: "error",
          errorMessage: "\u0007\n\t ",
        }),
        "assistant turn failed",
      );
      const truncated = getSanitizedAssistantError({
        role: "assistant",
        stopReason: "error",
        errorMessage: `${"a".repeat(MAX_TURN_ERROR_LENGTH - 2)}😀tail`,
      });
      assert.ok(truncated !== undefined);
      assert.equal(truncated.isWellFormed(), true);
      assert.ok(truncated.length <= MAX_TURN_ERROR_LENGTH);
      assert.equal(
        getSanitizedAssistantError({
          role: "assistant",
          stopReason: "stop",
          errorMessage: "ignored",
        }),
        undefined,
      );

      const base = {
        session: { id: "pi-1", cwd: "/repo", model: "fixture" },
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      };
      assert.equal(
        isLastMessageResult({
          ...base,
          latestTurnError: { entryId: "entry-1", error: "401 Unauthorized" },
        }),
        true,
      );
      assert.equal(
        isLastMessageResult({ ...base, latestTurnError: { entryId: "", error: "401" } }),
        false,
      );
      assert.equal(
        isLastMessageResult({
          ...base,
          latestTurnError: { entryId: "entry-1", error: "bad\nline" },
        }),
        false,
      );
    },
  );
});
