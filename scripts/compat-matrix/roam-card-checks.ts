import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { roamTools } from "../../src/durable/peer-contract.ts";
import { assertRecord, callMethod, importDynamicModule } from "./common.ts";

export async function checkIntercomWords(roamRoot: string, plugin: string): Promise<string> {
  // Like Chord, resolve the packed plugin's peer imports against this cell's host.
  const parentURL = pathToFileURL(join(roamRoot, "package.json")).href;
  const hooks = registerHooks({
    resolve: (name, context, next) =>
      next(name, name.startsWith("@earendil-works/pi-roam/") ? { ...context, parentURL } : context),
  });
  try {
    const cards = await importDynamicModule(join(plugin, "card-words.ts"));
    const { messages } = await importDynamicModule(join(plugin, "messages.ts"));
    const render = (value: unknown) => callMethod(messages, "render", value);
    for (const [status, expected] of [
      ["running", "Delegating to Reviewer"],
      ["cancelled", "Cancelled delegation to Reviewer"],
      ["done", "Delegated to Reviewer"],
    ]) {
      const label = assertRecord(
        callMethod(cards, "words", {
          name: roamTools.delegate,
          args: { kind: "object", value: { name: "Reviewer", task: "Check" } },
          status,
        }),
        "Delegation label",
      );
      assert.equal(render(label["verb"]), expected);
    }
    const line = (action: string, result: object, external = false) => {
      const value =
        action === "send"
          ? { action, to: "Editor", message: "Hi", external }
          : { action, to: "Not a recipient" };
      const call = {
        name: roamTools.intercom,
        args: { kind: "object", value },
        status: "done",
        ...(external ? { details: { action, ...result } } : { subject: { action, ...result } }),
      };
      const label = assertRecord(callMethod(cards, "words", call), "Intercom label");
      return [
        label["object"],
        render(label["verb"]),
        render(callMethod(cards, "description", call)),
      ];
    };
    for (const [action, subject, verb, description] of [
      ["list", { count: 2 }, "Listed peers", "2 peers"],
      ["status", { status: "connected" }, "Checked connection", "Connected"],
      ["status", { status: "local" }, "Checked connection", "Local"],
      ["claim", { status: "cleared" }, "Cleared activity", "Activity cleared"],
    ] as const) {
      assert.deepEqual(line(action, subject), [undefined, verb, description]);
    }
    const queued = line("send", { status: "queued", targetLabel: "Editor" });
    assert.deepEqual(queued, ["Editor", "Queued message for Editor", "Editor · Message queued"]);
    assert.deepEqual(line("send", { status: "queued" }, true), queued);
    assert.deepEqual(line("send", { status: "failed" }, true), [
      "Editor",
      "Could not message Editor",
      "Editor · Failed",
    ]);
    assert.deepEqual(line("send", { status: "pending", label: "Child" }), [
      "Child",
      "Messaged Child",
      "Child · Message sent",
    ]);
    const nestedFailedSend = {
      name: roamTools.intercom,
      args: {
        kind: "object",
        value: { action: "send", to: "Editor", message: "Hi", external: true },
      },
      status: "error",
      subject: { action: "send" },
      error: '{"accepted":false,"delivered":false,"reason":"offline"}',
    };
    const nestedFailedLabel = assertRecord(
      callMethod(cards, "words", nestedFailedSend),
      "Nested failed send label",
    );
    assert.deepEqual(
      [
        nestedFailedLabel["object"],
        render(nestedFailedLabel["verb"]),
        callMethod(cards, "description", nestedFailedSend),
      ],
      ["Editor", "Could not message Editor", ""],
    );
    assert.equal(callMethod(cards, "refusalReason", nestedFailedSend), "offline");
    const nestedUncertainSend = {
      name: roamTools.intercom,
      args: {
        kind: "object",
        value: { action: "send", to: "Editor", message: "Hi", external: true },
      },
      status: "error",
      subject: { action: "send" },
      error: '{"status":"uncertain","operationId":7,"message":"Delivery uncertain"}',
    };
    const nestedUncertainState = assertRecord(
      callMethod(cards, "presentation", nestedUncertainSend),
      "Nested uncertain send presentation",
    );
    assert.equal(nestedUncertainState["status"], "uncertain");
    const nestedUncertainLabel = assertRecord(
      callMethod(cards, "words", nestedUncertainSend),
      "Nested uncertain send label",
    );
    assert.deepEqual(
      [
        nestedUncertainLabel["object"],
        render(nestedUncertainLabel["verb"]),
        callMethod(cards, "description", nestedUncertainSend),
      ],
      ["Editor", "Could not confirm message to Editor", ""],
    );
    const refusal = (output: string, reason?: string) =>
      callMethod(cards, "refusalReason", {
        output,
        details: { action: "send", status: "failed", reason },
      });
    const offline = JSON.stringify({ accepted: false, reason: "offline" });
    assert.equal(refusal(offline), "offline");
    assert.equal(refusal(offline, "  Recipient disconnected  "), "Recipient disconnected");
    assert.equal(refusal(offline, " "), "offline");
    assert.equal(
      callMethod(cards, "refusalReason", {
        details: undefined,
        output: undefined,
        error: '{"accepted":false,"delivered":false,"reason":"offline"}',
      }),
      "offline",
    );
    assert.equal(refusal('{"accepted":false,"reason":"off'), undefined);
    assert.equal(refusal('{"accepted":false,"reason":false}'), undefined);
    const uncertain = line("send", { status: "uncertain", targetLabel: "Editor" }, true);
    assert.equal(uncertain[2], "Editor · Delivery uncertain");
    const uncertainFailure = callMethod(cards, "failure", nestedUncertainSend);
    assert.equal(render(uncertainFailure), "Delivery uncertain");
    assert.equal(
      render(callMethod(messages, "message", "managed", 1, "first")),
      "Used subagent controls",
    );
    assert.equal(
      render(callMethod(messages, "message", "managed", 3, "later")),
      "used subagent controls 3 times",
    );
    assert.equal(
      render(callMethod(messages, "message", "communicated", 1, "first")),
      "Used Intercom",
    );
    assert.equal(
      render(callMethod(messages, "message", "communicated", 3, "later")),
      "used Intercom 3 times",
    );
    const continuedCall = {
      name: roamTools.agentRuns,
      args: { kind: "object", value: { action: "continue", runId: 1, prompt: "next" } },
      status: "done",
      subject: { action: "continue", label: "Editor", status: "pending" },
    };
    const continuedLabel = assertRecord(
      callMethod(cards, "words", continuedCall),
      "Continued run label",
    );
    assert.equal(continuedLabel["object"], "Editor");
    assert.equal(render(continuedLabel["verb"]), "Continued Editor");
    assert.equal(render(callMethod(cards, "description", continuedCall)), "Editor · Continued");
    const cancelled = (call: object) => {
      const label = assertRecord(callMethod(cards, "words", call), "Cancelled call label");
      return [
        label["object"],
        render(label["verb"]),
        render(callMethod(cards, "description", call)),
      ];
    };
    assert.deepEqual(
      cancelled({
        name: roamTools.intercom,
        args: { kind: "object", value: { action: "send", to: "Editor", message: "Hi" } },
        status: "cancelled",
        subject: { action: "send", targetLabel: "Editor", status: "sent" },
      }),
      ["Editor", "Stopped messaging Editor", "Stopped"],
    );
    assert.deepEqual(
      cancelled({
        name: roamTools.delegate,
        args: { kind: "object", value: { task: "Audit" } },
        status: "cancelled",
        subject: { action: "delegate", status: "pending" },
      }),
      ["Audit", "Cancelled delegation to Audit", "Stopped"],
    );
    assert.deepEqual(
      cancelled({
        name: roamTools.delegate,
        args: { kind: "cut", text: '{"task":"' },
        status: "cancelled",
        subject: { action: "delegate", status: "pending" },
      }),
      [undefined, "Cancelled delegation", "Stopped"],
    );
    for (const action of ["inspect", "stop", "continue", "handled"] as const) {
      assert.deepEqual(
        cancelled({
          name: roamTools.agentRuns,
          args: { kind: "object", value: { action, runId: 1 } },
          status: "cancelled",
          subject: { action, label: "Editor" },
        }),
        [undefined, "Cancelled", "Stopped"],
      );
    }
    assert.deepEqual(
      cancelled({
        name: roamTools.intercom,
        args: { kind: "object", value: { action: "last", to: "Editor" } },
        status: "cancelled",
        subject: { action: "last", targetLabel: "Editor" },
      }),
      [undefined, "Cancelled", "Stopped"],
    );
    const cutClaim = (text: string, status: "running" | "done", subject?: object) => {
      const label = assertRecord(
        callMethod(
          cards,
          "words",
          {
            name: roamTools.intercom,
            args: { kind: "cut", text },
            status,
            ...(subject === undefined ? {} : { subject }),
          },
          status === "running",
        ),
        "Cut claim label",
      );
      return render(label["verb"]);
    };
    assert.equal(
      cutClaim('{"action":"claim","workingOn":"Reviewing', "running"),
      "Updating activity",
    );
    assert.equal(cutClaim('{"action":"claim","workingOn":"Reviewing', "done"), "Updated activity");
    assert.equal(cutClaim('{"action":"claim","workingOn":""}', "running"), "Clearing activity");
    assert.equal(
      cutClaim('{"action":"claim","workingOn":"Reviewing', "done", {
        action: "claim",
        status: "cleared",
      }),
      "Cleared activity",
    );
    assert.equal(
      render(
        callMethod(cards, "description", {
          name: roamTools.delegate,
          args: { kind: "object", value: { task: "Audit" } },
          status: "done",
          subject: {
            action: "delegate",
            forked: true,
            readOnly: true,
            model: "anthropic/claude-opus-4-6",
          },
        }),
      ),
      "Forked · Read-only · anthropic/claude-opus-4-6",
    );
    return "list, status, claim, cut claim, queued send, refusal reasons, uncertain delivery, and delegation steps";
  } finally {
    hooks.deregister();
  }
}
