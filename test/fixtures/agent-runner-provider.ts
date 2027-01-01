import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock } from "node:test";
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { obj, oneOf, str, type Static } from "@earendil-works/pi-schema";
import writeFileAtomic from "write-file-atomic";
import { read } from "../../src/agent/storage.ts";

const preflightSchema = obj({
  mode: oneOf(["streaming", "settled", "user", "queued"]),
  cwd: str(),
});

function writeTool(file: string, content: string) {
  return fauxAssistantMessage([fauxToolCall("write", { path: file, content })]);
}

function whenFile(pi: ExtensionAPI, file: string, ready: () => void): Promise<void> {
  if (fs.existsSync(file)) {
    ready();
    return Promise.resolve();
  }
  const armed = Promise.withResolvers<undefined>();
  const close = () => fs.unwatchFile(file, check);
  const check = () => {
    // The initial ENOENT callback proves the asynchronous baseline is armed.
    armed.resolve(undefined);
    if (fs.existsSync(file)) {
      close();
      ready();
    }
  };
  fs.watchFile(file, { interval: 25, persistent: false }, check);
  pi.on("session_shutdown", close);
  return armed.promise;
}

function preflightResponses(
  pi: ExtensionAPI,
  agentDir: string,
  { mode, cwd }: Static<typeof preflightSchema>,
) {
  const releaseInput = Promise.withResolvers<undefined>();
  const joinedWake = Promise.withResolvers<undefined>();
  let triggered = false;
  let nativeWake = false;
  let followUp = false;
  const sendWake = () => {
    pi.sendMessage(
      { customType: "fixture-wake", content: "NATIVE_WAKE", display: false },
      { triggerTurn: true },
    );
  };
  pi.on("input", async (event, ctx) => {
    if (event.text !== "DELEGATED_WRITE" || triggered) {
      return;
    }
    triggered = true;
    await Promise.resolve();
    if (mode === "user") {
      pi.events.emit("pi-change-working-dir:set-execution-cwd", {
        sessionManager: ctx.sessionManager,
        path: cwd,
      });
      pi.sendUserMessage("NATIVE_WAKE");
    } else {
      sendWake();
    }
    await releaseInput.promise;
  });

  if (mode === "streaming") {
    // Hold the native response until the runner actually joins the wake it raced.
    const waitForIdle = mock.method(AgentSession.prototype, "waitForIdle");
    mock.method(AgentSession.prototype, "waitForIdle", function (this: AgentSession) {
      if (nativeWake && !this.isIdle) {
        joinedWake.resolve(undefined);
      }
      return waitForIdle.call(this);
    });
  }
  pi.on("agent_settled", () => {
    if (!nativeWake) {
      return;
    }
    if (mode === "queued" && !followUp) {
      followUp = true;
      sendWake();
      return;
    }
    if (mode !== "streaming") {
      setImmediate(() => releaseInput.resolve(undefined));
    }
  });

  const wakeWrite = async () => {
    if (mode === "streaming") {
      releaseInput.resolve(undefined);
      await joinedWake.promise;
    }
    return writeTool(followUp ? "follow-up.md" : "wake.md", "Wake edit.\n");
  };
  return async (context: TranscriptContext) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      if (nativeWake && last.toolName === "change_dir") {
        return wakeWrite();
      }
      return fauxAssistantMessage(nativeWake ? "Independent wake completed" : "Delegated reply");
    }
    const message = JSON.stringify(last?.content ?? "");
    nativeWake = message.includes("NATIVE_WAKE");
    if (nativeWake) {
      return mode === "user" || followUp
        ? wakeWrite()
        : fauxAssistantMessage([fauxToolCall("change_dir", { path: cwd })]);
    }
    if (message.includes("DELEGATED_WRITE")) {
      const cwdSection = getCurrentSystemMessage(context.messages)?.sections?.["cwd"] ?? "";
      fs.writeFileSync(path.join(agentDir, "delegated-cwd"), cwdSection);
      return writeTool("delegated.md", "Delegated edit after wake.\n");
    }
    return fauxAssistantMessage("Initial reply");
  };
}

function runnerResponses(pi: ExtensionAPI, agentDir: string) {
  let idleWake = false;
  pi.on("session_start", () =>
    whenFile(pi, path.join(agentDir, "trigger-idle-wake"), () => {
      idleWake = true;
      pi.sendUserMessage("IDLE_WAKE_WRITE");
    }),
  );
  return async (context: TranscriptContext, options?: { readonly reasoning?: string }) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      if (idleWake) {
        idleWake = false;
        let verdict = "WRITTEN";
        if (last.isError) {
          verdict = JSON.stringify(last.content).includes("read-only") ? "BLOCKED" : "FAILED";
        }
        writeFileAtomic.sync(path.join(agentDir, "idle-wake-result"), verdict);
      }
      return fauxAssistantMessage("Write turn complete");
    }
    const message = JSON.stringify(last?.content ?? "");
    if (message.includes("IDLE_WAKE_WRITE")) {
      return writeTool("idle-wake.txt", "Idle wake.\n");
    }
    if (message.includes("INITIAL_WRITE")) {
      return writeTool("initial-write.txt", "Initial edit.\n");
    }
    if (message.includes("MOVED_WRITE")) {
      if (message.includes("HOLD_MOVED_WRITE")) {
        const release = Promise.withResolvers<undefined>();
        await whenFile(pi, path.join(agentDir, "release-write"), () => {
          release.resolve(undefined);
        });
        fs.writeFileSync(path.join(agentDir, "moved-request"), "");
        await release.promise;
      }
      return writeTool("moved-worktree.txt", `reasoning=${options?.reasoning ?? "off"}\n`);
    }
    return fauxAssistantMessage("Continuation reply");
  };
}

export default function (pi: ExtensionAPI): void {
  const agentDir = process.env["PI_CODING_AGENT_DIR"];
  assert.ok(
    agentDir !== undefined && agentDir !== "",
    "expected the runner's private agent directory",
  );
  const preflight = read(path.join(agentDir, "preflight.json"), preflightSchema);
  const respond =
    preflight === undefined
      ? runnerResponses(pi, agentDir)
      : preflightResponses(pi, agentDir, preflight);
  const worker = fauxProvider({
    provider: "runner-fixture",
    models: [{ id: "native-runner", reasoning: true }],
  });
  worker.setResponses(Array.from({ length: 12 }, () => respond));
  pi.registerProvider(worker.provider);
}
