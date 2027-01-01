import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { isRecord, recordAt } from "../../src/shared/unknown.ts";

const log = process.argv[2];
assert.ok(log !== undefined);
appendFileSync(log, `start ${process.pid}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const request: unknown = JSON.parse(line);
  assert.ok(isRecord(request));
  const { id, method } = request;
  if (typeof id !== "number" && typeof id !== "string") {
    continue;
  }
  let result: object;
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-fixture", version: "1" },
      };
      break;
    case "tools/list":
      result = {
        tools: [
          {
            name: "echo",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      };
      break;
    case "tools/call": {
      const params = recordAt(request, "params");
      assert.equal(params?.["name"], "echo");
      const text = recordAt(params, "arguments")?.["text"];
      assert.equal(typeof text, "string");
      result = { content: [{ type: "text", text: `stdio echo: ${String(text)}` }] };
      break;
    }
    default:
      throw new Error(`Unexpected MCP method: ${String(method)}`);
  }
  appendFileSync(log, `${method}\n`);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
appendFileSync(log, "stop\n");
