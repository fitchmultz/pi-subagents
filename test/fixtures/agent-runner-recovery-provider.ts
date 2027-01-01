import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { record, records } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";

export const recoveryProvider = "runner-recovery";
export const recoveryModel = "native-recovery";
export const recoveryReply = "Finished after preserving the saved change.";
export const appendCallId = "call_append_change";
export const unauthorizedMessage = "Invalid fixture credentials";

type Reply = "tool" | "disconnect" | "unauthorized" | "complete";

interface Request {
  readonly sessionId: string | string[] | undefined;
  readonly messages: readonly Record<string, unknown>[];
  readonly reply: Reply;
}

interface RecoveryProviderFixture {
  readonly requests: readonly Request[];
  readonly errors: readonly unknown[];
  readonly models: Record<string, unknown>;
  readonly releaseOutage: () => void;
}

function stream(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finishReason: "tool_calls" | "stop",
): void {
  const chunk = {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion.chunk",
    created: 1,
    model: recoveryModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

export async function startRecoveryProvider(
  t: TestContext,
  outage: number | "unauthorized",
  options: {
    readonly holdLastDisconnect?: boolean;
    readonly timeoutDisconnects?: "last" | "all" | undefined;
    readonly storedApiKey?: string;
  } = {},
): Promise<RecoveryProviderFixture> {
  const requests: Request[] = [];
  const errors: unknown[] = [];
  const lastDisconnect = Promise.withResolvers<undefined>();
  const releaseOutage = () => lastDisconnect.resolve(undefined);
  if (options.holdLastDisconnect !== true) {
    releaseOutage();
  }
  let disconnects = 0;
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      if (options.storedApiKey !== undefined) {
        assert.ok(
          request.headers.authorization === `Bearer ${options.storedApiKey}`,
          "Expected the stored fixture key on the loopback request",
        );
      }
      const messages = records(record(await json(request))["messages"]);
      let reply: Reply = "complete";
      if (!messages.some((message) => message["role"] === "tool")) {
        reply = "tool";
      } else if (outage === "unauthorized") {
        reply = "unauthorized";
      } else if (disconnects < outage) {
        reply = "disconnect";
      }
      requests.push({ sessionId: request.headers["x-session-affinity"], messages, reply });
      switch (reply) {
        case "tool":
          stream(
            response,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: appendCallId,
                  type: "function",
                  function: {
                    name: "bash",
                    arguments: JSON.stringify({
                      command:
                        "printf 'saved change\\n' >> changes.txt && printf 'change saved\\n'",
                    }),
                  },
                },
              ],
            },
            "tool_calls",
          );
          break;
        case "disconnect":
          disconnects++;
          if (disconnects === outage) {
            await lastDisconnect.promise;
          }
          // Leave selected requests unanswered until the native transport deadline.
          if (
            options.timeoutDisconnects !== "all" &&
            !(options.timeoutDisconnects === "last" && disconnects === outage)
          ) {
            request.socket.destroy();
          }
          break;
        case "unauthorized":
          response.writeHead(401, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify({
              error: { message: unauthorizedMessage, code: "invalid_api_key" },
            }),
          );
          break;
        case "complete":
          stream(response, { role: "assistant", content: recoveryReply }, "stop");
          break;
      }
    })().catch((error: unknown) => {
      errors.push(error);
      response.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  deferCleanup(t, async () => {
    releaseOutage();
    await server[Symbol.asyncDispose]();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    requests,
    errors,
    releaseOutage,
    models: {
      providers: {
        [recoveryProvider]: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          ...(options.storedApiKey === undefined ? { apiKey: "local-fixture" } : {}),
          models: [{ id: recoveryModel, compat: { sendSessionAffinityHeaders: true } }],
        },
      },
    },
  };
}
