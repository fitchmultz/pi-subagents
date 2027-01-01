import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { sendFailure } from "../../src/pi-intercom/outbound-results.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import { MAX_WORKING_ON_LENGTH } from "../../src/pi-intercom/validation.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { intercomSchema } from "../../src/pi-intercom/tool-schemas.ts";
import { textAt } from "../support/assertions.ts";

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

  nodeIt("leaves attachment-content diagnostics to Intercom execution", () => {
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
    "allows batch send and last, rejects invalid targets, and allows history pins for one recipient",
    () => {
      for (const request of [
        { action: "send", to: ["one", "two@remote"], message: "check" },
        { action: "last", to: ["one", "two"], exact: true, offset: 0, limit: 4 },
        { action: "last", to: ["one"], entryId: "pinned" },
        { action: "last", to: [" one ", "one"], exact: true, entryId: "pinned" },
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
        { action: "last", to: ["one", "ONE"], entryId: "pinned" },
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

  nodeIt("allows firstReply only for last with a target array", () => {
    for (const firstReply of [true, false]) {
      const valid = { action: "last", to: ["one"], firstReply } as const;
      assertValid(intercomValidator, valid);
      assert.equal(validateIntercomArguments(valid), undefined);
      for (const invalid of [
        { action: "last", to: "one", firstReply },
        { action: "send", to: ["one", "two"], message: "check", firstReply },
        { action: "list", firstReply },
      ] as const) {
        assert.match(
          textAt(validateIntercomArguments(invalid)?.content),
          /firstReply.*last.*array/,
        );
      }
    }
  });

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

    assert.throws(() => assertValid(intercomValidator, { action: "invalid" }));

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

  nodeIt("send failures distinguish uncertain delivery from retryable errors", () => {
    const unconfirmed = sendFailure(new Error("Connection closed"), { kind: "unconfirmed" });
    assert.match(textAt(unconfirmed.content), /Run `intercom` with `action: "list"`/);
    assert.match(
      textAt(unconfirmed.content),
      /Check the recipient before retrying.*may still arrive/,
    );
    assert.equal(unconfirmed.details?.["deliveryUnknown"], true);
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
