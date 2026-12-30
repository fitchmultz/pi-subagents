import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";

export default function fixture(pi: ExtensionAPI): void {
  const root = process.env["OBSERVE_TEST_ROOT"];
  if (root === undefined) {
    throw new Error("OBSERVE_TEST_ROOT required");
  }
  const child = process.env["PI_INTERCOM_PARENT_SESSION_ID"] !== undefined;
  if (!child) {
    pi.on("tool_result", (event) => {
      if (event.toolName === "delegate") {
        return {
          content: [
            {
              type: "text",
              text: `DELEGATE_OUTPUT_START ${"wrapped 雪😀 output ".repeat(100)} DELEGATE_OUTPUT_END`,
            },
          ],
        };
      }
      return;
    });
    pi.registerCommand("observer-cards", {
      description: "Publish isolated renderer fixtures without waking the model",
      handler: (args) => {
        if (args === "short") {
          pi.sendMessage(
            { customType: "intercom_message", content: "**SHORT_CARD**", display: true },
            { triggerTurn: false },
          );
          return Promise.resolve();
        }
        for (const customType of [
          "agent-completion",
          "subagent-notify",
          "intercom_message",
          "subagent-human-message",
        ]) {
          pi.sendMessage(
            {
              customType,
              content: `${customType} **CARD_START** ${"wrapped 雪😀 detail ".repeat(50)} CARD_END`,
              display: true,
            },
            { triggerTurn: false },
          );
        }
        return Promise.resolve();
      },
    });
  }
  let observerCommand: boolean | undefined;
  pi.on("session_start", (_event, ctx) => {
    observerCommand ??= pi.getCommands().some((command) => command.name === "agents");
    fs.appendFileSync(
      path.join(root, "sessions.jsonl"),
      JSON.stringify({
        child,
        pid: process.pid,
        owner: ctx.sessionManager.getSessionId(),
        mode: ctx.mode,
        observerCommand,
      }) + "\n",
    );
  });
  const provider = createFauxCore({
    provider: "observe-fixture",
    models: [{ id: "native-observe", reasoning: false }],
  });
  provider.setResponses(
    Array.from({ length: 20 }, () => async (context, options) => {
      const result = context.messages.some((message) => message.role === "toolResult");
      if (child) {
        return result
          ? fauxAssistantMessage("CHILD_FINAL_FACT")
          : fauxAssistantMessage(
              [
                { type: "text", text: "CHILD_TEXT_LIVE 雪😀" },
                { type: "toolCall", id: "observe-gate", name: "observe_gate", arguments: {} },
              ],
              { stopReason: "toolUse" },
            );
      }
      if (result) {
        fs.writeFileSync(path.join(root, "parent-ready"), "ready");
        while (
          !fs.existsSync(path.join(root, "release-parent")) &&
          options?.signal?.aborted !== true
        ) {
          await delay(20);
        }
        return fauxAssistantMessage("PARENT_FINAL_FACT");
      }
      return fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id: "observe-delegate",
            name: "delegate",
            arguments: {
              prompt: "OBSERVE_CHILD",
              name: "watch-child 雪",
              context: process.env["OBSERVE_TEST_CONTEXT"] === "fork" ? "fork" : "fresh",
            },
          },
        ],
        { stopReason: "toolUse" },
      );
    }),
  );
  const stream: typeof provider.stream = (model, context, options) => {
    fs.appendFileSync(
      path.join(root, "requests.jsonl"),
      JSON.stringify({ child, count: context.messages.length }) + "\n",
    );
    if (
      !child ||
      !context.messages.some((message) => message.role === "toolResult") ||
      !context.messages.some(
        (message) =>
          message.role === "user" && JSON.stringify(message.content).includes("OBSERVE_CHILD"),
      )
    ) {
      return provider.stream(model, context, options);
    }
    const output = createAssistantMessageEventStream();
    const gate = async (name: string) => {
      fs.writeFileSync(path.join(root, `gate-${name}`), "ready");
      while (!fs.existsSync(path.join(root, `release-${name}`))) {
        options?.signal?.throwIfAborted();
        await delay(10);
      }
    };
    const message: AssistantMessage = {
      ...fauxAssistantMessage([]),
      api: model.api,
      provider: model.provider,
      model: model.id,
    };
    const play = async () => {
      output.push({ type: "start", partial: message });
      const thinking = fauxThinking("CHILD_THINKING_FACT settled before answering");
      const thought = { ...message, content: [thinking] };
      output.push({
        type: "thinking_start",
        contentIndex: 0,
        partial: { ...message, content: [fauxThinking("")] },
      });
      output.push({
        type: "thinking_delta",
        contentIndex: 0,
        delta: thinking.thinking,
        partial: thought,
      });
      output.push({
        type: "thinking_end",
        contentIndex: 0,
        content: thinking.thinking,
        partial: thought,
      });
      let answer = "";
      const partial = () => ({ ...message, content: [thinking, fauxText(answer)] });
      output.push({ type: "text_start", contentIndex: 1, partial: partial() });
      const append = (delta: string) => {
        answer += delta;
        output.push({ type: "text_delta", contentIndex: 1, delta, partial: partial() });
      };
      append("CHILD_STREAM_START");
      await gate("stream-start");
      for (let index = 0; index < 40; index++) {
        append(`\nChild streaming row ${String(index)} 雪😀`);
        if (index === 20) {
          await gate("stream-middle");
        }
      }
      append("\nCHILD_FINAL_FACT");
      const done = partial();
      output.push({ type: "text_end", contentIndex: 1, content: answer, partial: done });
      output.push({ type: "done", reason: "stop", message: done });
      output.end(done);
    };
    play().catch((error: unknown) => {
      const failed: AssistantMessage = {
        ...message,
        stopReason: "error",
        errorMessage: String(error),
      };
      output.push({ type: "error", reason: "error", error: failed });
      output.end(failed);
    });
    return output;
  };
  pi.registerProvider(
    createProvider({
      id: provider.provider,
      auth: { apiKey: { name: "Observe", resolve: () => Promise.resolve({ auth: {} }) } },
      models: provider.models,
      api: { stream, streamSimple: stream },
    }),
  );
  pi.registerTool({
    name: "observe_gate",
    label: "Observe gate",
    description: "Native held tool for passive observer verification",
    parameters: Type.Object({}),
    execute: async (_id, _args, signal, onUpdate) => {
      let progress = "";
      const control = path.join(root, "progress-child");
      fs.writeFileSync(path.join(root, "child-ready"), "ready");
      while (!fs.existsSync(path.join(root, "release-child"))) {
        if (signal?.aborted === true) {
          break;
        }
        if (fs.existsSync(control)) {
          const next = fs.readFileSync(control, "utf8");
          if (next !== progress) {
            progress = next;
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text: `LIVE_PROGRESS_${progress}\n${Array.from({ length: 80 }, (_, index) => `LIVE_ROW_${progress}_${String(index).padStart(2, "0")} 雪😀`).join("\n")}\nLIVE_PROGRESS_${progress}_END`,
                },
              ],
              details: { progress },
            });
          }
        }
        await delay(20);
      }
      return {
        content: [{ type: "text", text: "CHILD_TOOL_ERROR_FACT" }],
        details: undefined,
        isError: true,
      };
    },
  });
}
