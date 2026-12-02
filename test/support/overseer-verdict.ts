import assert from "node:assert/strict";
import {
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { json, record, records } from "./assertions.ts";

function findingSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return record(record(record(schema.properties).findings).items);
}

export async function streamMalformedAnthropicVerdict(
  model: Model<"anthropic-messages">,
  context: Context,
  toolName: string,
): Promise<AssistantMessage> {
  const tool = context.tools?.[0];
  assert.ok(tool !== undefined);
  assert.equal(tool.name, toolName);
  assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
  const local = record(tool.parameters);
  const original = structuredClone(local);
  assert.equal(Object.hasOwn(local, "additionalProperties"), false);
  assert.equal(Object.hasOwn(findingSchema(local), "additionalProperties"), false);

  const events = [
    { type: "message_start", message: { model: model.id, usage: { input_tokens: 1 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_verdict", name: toolName, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"action":"ok","findings":[]}}' },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  let requestTool: Record<string, unknown> | undefined;
  const response = await streamSimple(model, normalizeContext(context), {
    apiKey: "test-key",
    fetch: async (_url, init) => {
      const body = init?.body;
      assert.ok(typeof body === "string");
      requestTool = records(json(body).tools).find((entry) => entry.name === toolName);
      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  }).result();

  assert.ok(requestTool !== undefined, response.errorMessage);
  assert.equal(requestTool.strict, true);
  const schema = record(requestTool.input_schema);
  assert.equal(schema.additionalProperties, false);
  assert.equal(findingSchema(schema).additionalProperties, false);
  assert.deepEqual(local, original);

  assert.equal(response.stopReason, "toolUse", response.errorMessage);
  const verdict = response.content[0];
  assert.ok(verdict?.type === "toolCall");
  assert.match(
    verdict.argumentsError ?? "",
    /Received arguments:\n\{"action":"ok","findings":\[\]\}\}/u,
  );
  return response;
}
