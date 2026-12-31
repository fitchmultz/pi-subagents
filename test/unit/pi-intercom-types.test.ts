import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { sendPacket } from "../../src/pi-intercom/broker/client-send.ts";
import { isLastMessageResult } from "../../src/pi-intercom/broker/last.ts";
import { parseBrokerTarget } from "../../src/pi-intercom/broker/targets.ts";
import { getSanitizedAssistantError, previewText } from "../../src/pi-intercom/message-format.ts";
import { sendFailure } from "../../src/pi-intercom/outbound-results.ts";
import {
  EXTERNAL_TOOL_DEFINITIONS,
  parseExternalToolCall,
} from "../../src/pi-intercom/harness/mcp-server.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { intercomSchema } from "../../src/pi-intercom/tool-schemas.ts";
import {
  isAttachment,
  isMessage,
  isSessionRegistration,
  normalizeMessage,
  normalizeSessionInfo,
} from "../../src/pi-intercom/types.ts";
import { MAX_TURN_ERROR_LENGTH, MAX_WORKING_ON_LENGTH } from "../../src/pi-intercom/validation.ts";
import { record, text, textAt } from "../support/assertions.ts";

const message = { id: "m1", timestamp: 1, content: { text: "hello" } };

nodeIt("previews repair lone surrogates before preserving or truncating text", () => {
  assert.equal(previewText(" \ud800 text\udc00 "), "� text�");
  assert.equal(previewText("\udc00ab😀tail", 5), "�ab…");
});

nodeIt("invalid claims and invalid history targets fail local argument validation", () => {
  const maxClaim = "a".repeat(MAX_WORKING_ON_LENGTH);
  assert.equal(
    validateIntercomArguments({ action: "claim", message: `  ${maxClaim} ` }),
    undefined,
  );
  assert.match(
    validateIntercomArguments({ action: "claim", message: `${maxClaim}x` })?.content[0]?.text ?? "",
    /Shorten the claim/u,
  );
  for (const to of [undefined, "", "worker\n"]) {
    assert.equal(
      validateIntercomArguments({ action: "last", ...(to === undefined ? {} : { to }) })?.isError,
      true,
    );
  }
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
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", lastSeen: Number.POSITIVE_INFINITY }),
      false,
    );
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", startedAt: Number.NaN }),
      false,
    );
    assert.equal(isSessionRegistration({ cwd: "/tmp", model: "bad\nmodel" }), false);
    assert.equal(isSessionRegistration({ cwd: "/tmp", model: "test", lastTurnError: "" }), false);
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", lastTurnError: "bad\nline" }),
      false,
    );
    assert.equal(
      isSessionRegistration({
        cwd: "/tmp",
        model: "test",
        lastTurnError: "x".repeat(MAX_TURN_ERROR_LENGTH + 1),
      }),
      false,
    );
    assert.equal(isSessionRegistration({ cwd: "/tmp", model: "test", gitRepo: "" }), false);
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", gitRepo: "bad\nrepo" }),
      false,
    );
    assert.equal(isSessionRegistration({ cwd: "/tmp", model: "test", gitBranch: "" }), false);
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", gitBranch: "bad\nbranch" }),
      false,
    );
    assert.equal(isSessionRegistration({ cwd: "/tmp", model: "test", workingOn: "" }), false);
    assert.equal(
      isSessionRegistration({ cwd: "/tmp", model: "test", workingOn: "bad\nline" }),
      false,
    );
    assert.equal(
      isSessionRegistration({
        cwd: "/tmp",
        model: "test",
        workingOn: "x".repeat(MAX_WORKING_ON_LENGTH + 1),
      }),
      false,
    );
    assert.equal(
      isSessionRegistration({
        cwd: "/tmp",
        model: "test",
        workingOn: "valid task",
        workingOnUpdatedAt: 1_700_000_000_000,
      }),
      true,
    );
    assert.equal(
      isSessionRegistration({
        cwd: "/tmp",
        model: "test",
        workingOn: "valid task",
        workingOnUpdatedAt: Number.NaN,
      }),
      false,
    );
    assert.equal(
      isSessionRegistration({
        cwd: "/tmp",
        model: "test",
        workingOn: "valid task",
        workingOnUpdatedAt: "not-a-number",
      }),
      false,
    );
    for (const field of ["activeSubagents", "activeBackgroundJobs"] as const) {
      for (const valid of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
        assert.equal(
          isSessionRegistration({ cwd: "/tmp", model: "test", [field]: valid }),
          true,
          `${field}=${valid}`,
        );
        assert.equal(
          normalizeSessionInfo({ id: "s1", cwd: "/tmp", model: "test", [field]: valid })?.[field],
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
          isSessionRegistration({ cwd: "/tmp", model: "test", [field]: invalid }),
          false,
          `${field}=${String(invalid)}`,
        );
        assert.equal(
          normalizeSessionInfo({ id: "s1", cwd: "/tmp", model: "test", [field]: invalid }),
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

nodeDescribe("intercomSchema strict property validation", () => {
  const intercomValidator = compile(intercomSchema);
  const tool = {
    name: "intercom",
    description: "Intercom tool",
    parameters: intercomSchema,
  };

  nodeIt("accepts valid root and attachment properties", () => {
    const valid = {
      action: "send",
      to: "worker",
      message: "Check this attachment",
      attachments: [
        {
          type: "file",
          name: "src/index.ts",
          content: "export {};",
          language: "ts",
        },
      ],
    };
    assertValid(intercomValidator, valid);
    validateToolArguments(tool, {
      type: "toolCall",
      id: "call-valid",
      name: "intercom",
      arguments: valid,
    });
    for (const claim of [
      { action: "claim", message: "PSA-203 session visibility" },
      { action: "claim", message: "" },
    ]) {
      assertValid(intercomValidator, claim);
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call-claim",
        name: "intercom",
        arguments: claim,
      });
    }
  });

  nodeIt("describes action-specific fields and leaves content diagnostics to execute", () => {
    const fields = intercomSchema.properties;
    for (const field of [fields.scope, fields.children, fields.device]) {
      assert.match(text(record(field)["description"]), /list/);
    }
    for (const field of [fields.exact, fields.entryId, fields.limit, fields.offset]) {
      assert.match(text(record(field)["description"]), /last/);
    }
    for (const invalid of [{ name: "" }, { language: "" }, { content: "\u001b[1mmarked" }]) {
      validateToolArguments(tool, {
        type: "toolCall",
        id: "invalid",
        name: "intercom",
        arguments: {
          action: "send",
          to: "peer",
          message: "example",
          attachments: [{ type: "snippet", name: "file", content: "text", ...invalid }],
        },
      });
    }
  });

  nodeIt(
    "allows batch send and last while rejecting invalid targets and multi-target pinned history",
    () => {
      for (const request of [
        { action: "send", to: ["one", "two@remote"], message: "check" },
        { action: "last", to: ["one", "two"], exact: true, offset: 0, limit: 4 },
      ]) {
        assertValid(intercomValidator, request);
        const parsed = parseExternalToolCall({ name: "intercom", arguments: request });
        assert.ok(parsed.ok && parsed.tool === "intercom");
        assert.deepEqual(parsed.value.to, request.to);
        assert.equal(parsed.value.exact, request.exact);
        assert.equal(validateIntercomArguments(parsed.value), undefined);
      }
      for (const params of [
        { action: "last", to: [], offset: 0 },
        { action: "last", to: ["one", " \n"] },
        { action: "last", to: ["one", "two"], entryId: "pinned" },
        { action: "last", to: ["one", "ONE"], exact: true, entryId: "pinned" },
        { action: "list", to: ["one"] },
        { action: "status", to: ["one"] },
        { action: "claim", to: ["one"], message: "claim" },
      ] as const) {
        assert.equal(validateIntercomArguments(params)?.isError, true);
      }
      assert.equal(
        parseExternalToolCall({ name: "intercom", arguments: { action: "list", exact: true } }).ok,
        false,
      );
      assert.equal(
        validateIntercomArguments({ action: "last", to: [" one ", "one"], entryId: "pinned" }),
        undefined,
      );
      assert.equal(
        validateIntercomArguments({
          action: "list",
          device: "all",
          scope: "project",
          children: false,
        }),
        undefined,
      );
    },
  );

  nodeIt("rejects unexpected properties on the root schema and attachment items", () => {
    const rootExtra = { action: "list", extraField: true };
    assert.throws(() => assertValid(intercomValidator, rootExtra));
    assert.throws(() => {
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call-root-extra",
        name: "intercom",
        arguments: rootExtra,
      });
    });

    for (const removed of [
      { action: "send", to: "worker", message: "Hi", delivery: "queue" },
      { action: "send", to: "worker", message: "Hi", delivery: "passive" },
      { action: "send", to: "worker", message: "Hi", delivery: "steer" },
      { action: "send", to: "worker", message: "Hi", passive: true },
      { action: "send", to: "worker", message: "Hi", expectsReply: true },
      { action: "send", to: "worker", message: "Hi", queueMode: "replace", threadId: "t1" },
      { action: "send", to: "worker", message: "Hi", replyTo: "msg-1" },
      { action: "ask", to: "worker", message: "Hi" },
      { action: "reply", message: "Hi" },
      { action: "pending" },
    ]) {
      assert.throws(() => assertValid(intercomValidator, removed));
    }

    const failed = sendFailure(new Error("Connection closed"), { kind: "unconfirmed" });
    assert.match(textAt(failed.content), /Run `intercom` with `action: "list"`/);
    assert.match(textAt(failed.content), /Check the recipient before retrying.*may still arrive/);
    assert.equal(failed.details?.["deliveryUnknown"], true);

    const externalIntercom = EXTERNAL_TOOL_DEFINITIONS.find(({ name }) => name === "intercom");
    assert.ok(externalIntercom);
    assert.match(
      externalIntercom.description,
      /wakes idle or steers busy peers \(waits through prep\/compaction\)/u,
    );
    assert.doesNotMatch(externalIntercom.description, /immediate steering/u);

    const attachmentExtra = {
      action: "send",
      to: "worker",
      message: "Hello",
      attachments: [
        {
          type: "snippet",
          name: "snippet.ts",
          content: "const x = 1;",
          extraAttachmentField: "nope",
        },
      ],
    };
    assert.throws(() => assertValid(intercomValidator, attachmentExtra));
    assert.throws(() => {
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call-attachment-extra",
        name: "intercom",
        arguments: attachmentExtra,
      });
    });
  });

  nodeIt("send failures tailor recovery actions and guidance by cause", () => {
    const failed = (
      error: string,
      progress: Parameters<typeof sendFailure>[1] = { kind: "not-sent" },
    ) => sendFailure(new Error(error), progress).details?.["nextActions"];

    assert.deepEqual(failed("Only a main session reaches other devices. Ask your main to do it."), [
      { action: "send", guidance: "Ask your main to send to the other device." },
    ]);
    assert.deepEqual(failed('No devices are configured. Set "device" in /tmp/config.json.'), [
      { action: "send", guidance: "Update the Intercom device configuration and retry." },
    ]);
    assert.deepEqual(failed('No devices are configured. Set "otherDevices" in /tmp/config.json.'), [
      { action: "send", guidance: "Update the Intercom device configuration and retry." },
    ]);
    assert.deepEqual(failed("No devices are configured."), [
      { action: "send", guidance: "Configure the device alias and other devices, then retry." },
    ]);
    assert.deepEqual(failed("message too large"), [
      { action: "send", guidance: "Correct the message content or size, then send again." },
    ]);
    assert.deepEqual(
      failed(
        "Not sent to far: its pi-subagents has no cross-device command; update pi-subagents there",
      ),
      [{ action: "send", guidance: "Update pi-subagents on that device before retrying." }],
    );
    assert.deepEqual(failed("This broker does not support guarded delivery; no message sent."), [
      { action: "send", guidance: "Upgrade the local Intercom broker before retrying." },
    ]);
    for (const command of ["batch", "last"]) {
      assert.deepEqual(failed(`Unsupported command "${command}".`), [
        { action: "send", guidance: "Update pi-subagents on that device before retrying." },
      ]);
    }
    assert.deepEqual(failed("Connection closed"), [
      { action: "send", guidance: "Check the connection or device availability, then retry." },
    ]);
    assert.deepEqual(failed('Multiple sessions named "worker" match this target'), [
      { action: "list" },
      { action: "send", guidance: "Retry with an exact active recipient target." },
    ]);
    assert.deepEqual(
      failed("lost acknowledgement", {
        kind: "acknowledged",
        result: { id: "m1", accepted: true, delivered: false },
      }),
      [
        { action: "list" },
        {
          action: "send",
          guidance:
            "The original message was accepted. Check the recipient before sending it again.",
        },
      ],
    );
  });
});
