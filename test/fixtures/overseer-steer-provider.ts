import * as fs from "node:fs";
import * as path from "node:path";
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import writeFileAtomic from "write-file-atomic";

function hasMessage(context: TranscriptContext, needle: string): boolean {
  return context.messages.some((message) => JSON.stringify(message.content).includes(needle));
}

function requestCwd(context: TranscriptContext): string {
  return getCurrentSystemMessage(context.messages)?.sections?.cwd ?? "";
}

function timerEdit(startJob: boolean) {
  const calls = [
    fauxToolCall("write", {
      path: "src/timer.ts",
      content: "export const INTERVAL_MS = 5 * 60_000;\n",
    }),
  ];
  if (startJob) {
    calls.push(
      fauxToolCall("background_command", {
        action: "start",
        command: "while [ ! -e .git/release-job ]; do sleep 0.05; done; echo done > job.txt",
      }),
    );
  }
  return fauxAssistantMessage(calls);
}

function auditResponses(pi: ExtensionAPI, cwd: string) {
  const markerPath = (name: string) => path.join(cwd, ".git", name);
  const modeFile = markerPath("audit-mode");
  if (!fs.existsSync(modeFile)) {
    return;
  }
  const mode = fs.readFileSync(modeFile, "utf8");
  const wakeDirectoryFile = markerPath("wake-cwd");
  const wakeDirectory = fs.existsSync(wakeDirectoryFile)
    ? fs.readFileSync(wakeDirectoryFile, "utf8")
    : undefined;
  const changed = Promise.withResolvers<undefined>();
  const joined = Promise.withResolvers<undefined>();
  const preflight = mode.startsWith("preflight");
  if (preflight) {
    let triggered = false;
    pi.on("input", async (event, ctx) => {
      if (event.text === "AUDIT_EDIT_AFTER_WAKE" && !triggered) {
        triggered = true;
        await Promise.resolve();
        if (mode === "preflight-user") {
          pi.events.emit("pi-change-working-dir:set-execution-cwd", {
            sessionManager: ctx.sessionManager,
            path: wakeDirectory,
          });
          pi.sendUserMessage("AUDIT_NATIVE_WAKE");
        } else {
          pi.sendMessage(
            { customType: "audit-wake", content: "AUDIT_NATIVE_WAKE", display: false },
            { triggerTurn: true },
          );
        }
        await changed.promise;
      }
    });
  }
  if (mode === "entry" || mode === "preflight") {
    const nativeWait = mock.method(AgentSession.prototype, "waitForIdle");
    mock.method(AgentSession.prototype, "waitForIdle", function (this: AgentSession) {
      if (!this.isIdle && fs.existsSync(markerPath("wake-streaming"))) {
        fs.writeFileSync(markerPath("actor-joined-wake"), "");
        joined.resolve(undefined);
      }
      return nativeWait.call(this);
    });
  }
  if (mode === "stop") {
    // Fitch Pi asks extensions for background work before aborting the session.
    // Hold that query until settlement to exercise the runner's own stop check.
    const settled = Promise.withResolvers<undefined>();
    pi.on("agent_settled", () => settled.resolve(undefined));
    Reflect.apply(pi.on.bind(pi), undefined, [
      "background_work",
      async () => {
        if (fs.existsSync(markerPath("git-blocked"))) {
          await settled.promise;
        }
      },
    ]);
  } else if (mode !== "timeout" && !preflight) {
    const marker = markerPath("git-blocked");
    const beginWake = () => {
      if (fs.existsSync(marker)) {
        fs.unwatchFile(marker, beginWake);
        pi.sendUserMessage("AUDIT_NATIVE_WAKE");
      }
    };
    pi.on("session_start", () => {
      fs.watchFile(marker, { interval: 10 }, beginWake);
    });
    pi.on("session_shutdown", () => fs.unwatchFile(marker, beginWake));
  }
  let wasWake = false;
  let followUp = false;
  pi.on("agent_settled", () => {
    if (wasWake) {
      fs.writeFileSync(markerPath("wake-settled"), "");
      if (mode === "preflight-queued" && !followUp) {
        followUp = true;
        pi.sendMessage(
          { customType: "audit-followup", content: "AUDIT_NATIVE_WAKE", display: false },
          { triggerTurn: true },
        );
        return;
      }
      if (preflight && mode !== "preflight") {
        setImmediate(() => changed.resolve(undefined));
      }
    } else if (mode !== "entry" && mode !== "stop") {
      if (mode === "timeout") {
        fs.writeFileSync(path.join(cwd, "terminal-edit.txt"), "edited\n");
      }
      fs.writeFileSync(markerPath("arm-git"), "");
    }
  });
  const wakeWrite = async () => {
    if (mode === "preflight") {
      // Let the delegated preflight lose the idle slot, then finish a relative tool call.
      changed.resolve(undefined);
      await joined.promise;
    }
    const file = followUp ? "follow-up.md" : "wake.md";
    return fauxAssistantMessage([fauxToolCall("write", { path: file, content: "Wake edit.\n" })]);
  };
  const wakeResponse = async () => {
    fs.writeFileSync(markerPath("wake-streaming"), "");
    if (mode === "preflight-user" || followUp) {
      return wakeWrite();
    }
    if (mode === "entry") {
      const deadline = Date.now() + 9_000;
      while (!fs.existsSync(markerPath("actor-joined-wake")) && Date.now() < deadline) {
        await delay(10);
      }
    }
    return wakeDirectory === undefined
      ? fauxAssistantMessage("INDEPENDENT_REPLY")
      : fauxAssistantMessage([fauxToolCall("change_dir", { path: wakeDirectory })]);
  };
  const respond = async (context: TranscriptContext) => {
    const lastMessage = context.messages.at(-1);
    if (lastMessage?.role === "toolResult") {
      if (preflight && wasWake && lastMessage.toolName === "change_dir") {
        return wakeWrite();
      }
      return fauxAssistantMessage(wasWake ? "INDEPENDENT_REPLY" : "DELEGATED_REPLY");
    }
    const input = { ...context, messages: context.messages.slice(-1) };
    wasWake = hasMessage(input, "AUDIT_NATIVE_WAKE");
    if (wasWake) {
      return wakeResponse();
    }
    if (hasMessage(input, "AUDIT_EDIT_AFTER_WAKE")) {
      writeFileAtomic.sync(markerPath("delegated-cwd"), requestCwd(context));
      return fauxAssistantMessage([
        fauxToolCall("write", { path: "first-turn.md", content: "Delegated edit after wake.\n" }),
      ]);
    }
    return fauxAssistantMessage("DELEGATED_REPLY");
  };
  return Array.from({ length: 8 }, () => respond);
}

export default function fixture(pi: ExtensionAPI): void {
  const cwd = process.env.OVERSEER_TEST_REPO;
  const skepticLog = process.env.OVERSEER_TEST_SKEPTIC_LOG;
  if (cwd === undefined || skepticLog === undefined) {
    throw new Error(
      "The overseer fixture requires OVERSEER_TEST_REPO and OVERSEER_TEST_SKEPTIC_LOG.",
    );
  }

  const worker = fauxProvider({
    provider: "overseer-fixture",
    models: [
      { id: "native-overseer", reasoning: false },
      { id: "native-overseer-reasoning", reasoning: true },
    ],
  });

  const audit = auditResponses(pi, cwd);
  if (audit !== undefined) {
    worker.setResponses(audit);
    pi.registerProvider(worker.provider);
    return;
  }

  if (process.env.OVERSEER_TEST_LANE_REUSE === "1") {
    const silentWork = path.join(cwd, ".git", "silent-work");
    if (fs.existsSync(silentWork)) {
      // An extension can withdraw work without starting another model turn.
      Reflect.apply(pi.on.bind(pi), undefined, [
        "background_work",
        () => ({
          work: fs.existsSync(silentWork)
            ? [
                {
                  id: "silent",
                  description: "Pending edit",
                  cancel: async () => fs.rmSync(silentWork),
                },
              ]
            : [],
        }),
      ]);
    }
    const triggerFile = path.join(cwd, ".git", "trigger-idle-wake");
    const idleResultFile = path.join(cwd, ".git", "idle-wake-result");
    let idleWakeInFlight = false;
    const pollIdleWake = setInterval(() => {
      if (idleWakeInFlight || !fs.existsSync(triggerFile)) {
        return;
      }
      idleWakeInFlight = true;
      fs.rmSync(triggerFile, { force: true });
      pi.sendUserMessage("IDLE_WAKE_WRITE");
    }, 25);
    pollIdleWake.unref();
    pi.on("session_shutdown", () => {
      clearInterval(pollIdleWake);
    });
    const respond = (context: TranscriptContext, options?: { readonly reasoning?: string }) => {
      const last = context.messages.at(-1);
      const reasoning = options?.reasoning ?? "off";
      if (last?.role === "toolResult") {
        const blocked = JSON.stringify(last.content).includes("read-only");
        const verdict = blocked ? "BLOCKED" : "WRITTEN";
        if (idleWakeInFlight) {
          idleWakeInFlight = false;
          writeFileAtomic.sync(idleResultFile, verdict);
        }
        return fauxAssistantMessage(`LANE_RESULT:${verdict}:REASONING=${reasoning}`);
      }
      const text = JSON.stringify(last?.content ?? "");
      if (text.includes("IDLE_WAKE_WRITE")) {
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "idle-wake.txt", content: "idle\n" }),
        ]);
      }
      if (text.includes("PROMOTE_RECON")) {
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "recon-attempt.txt", content: "recon\n" }),
        ]);
      }
      if (text.includes("PROMOTE_IMPLEMENT")) {
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "implemented.txt", content: `reasoning=${reasoning}\n` }),
        ]);
      }
      if (text.includes("PROMOTE_SKEPTIC_WRITE")) {
        return timerEdit(text.includes("START_JOB"));
      }
      const lastReply = context.messages.findLastIndex((message) => message.role === "assistant");
      const inputs = context.messages.slice(lastReply + 1);
      if (
        inputs.some((message) => JSON.stringify(message.content).includes("FIX_INTERVAL_TO_60S"))
      ) {
        writeFileAtomic.sync(`${skepticLog}.worker`, JSON.stringify(context.messages));
        return fauxAssistantMessage([
          fauxToolCall("write", {
            path: "src/timer.ts",
            content: "export const INTERVAL_MS = 60_000;\n",
          }),
        ]);
      }
      if (text.includes("PROMOTE_NEW_CWD")) {
        return fauxAssistantMessage([
          fauxToolCall("write", {
            path: "moved-worktree.txt",
            content: `reasoning=${reasoning}\n`,
          }),
        ]);
      }
      return fauxAssistantMessage(`LANE_REPLY:REASONING=${reasoning}`);
    };
    worker.setResponses(Array.from({ length: 16 }, () => respond));
    pi.registerProvider(worker.provider);
    const laneSkeptic = fauxProvider({
      provider: "overseer-skeptic-fixture",
      models: [{ id: "grounded-skeptic", reasoning: true }],
    });
    laneSkeptic.setResponses(
      Array.from({ length: 4 }, () => async (context: TranscriptContext) => {
        const text = JSON.stringify(context.messages);
        writeFileAtomic.sync(skepticLog, text);
        if (text.includes("PROMOTE_IMPLEMENT_WITH_NOTE")) {
          return fauxAssistantMessage(
            JSON.stringify({
              action: "flag",
              findings: [
                {
                  kind: "bug",
                  file: "implemented.txt",
                  excerpt: "reasoning=off",
                  why: "Confirm the default reasoning level.",
                  blocking: false,
                },
              ],
            }),
          );
        }
        if (text.includes("INTERVAL_MS = 5 * 60_000")) {
          return fauxAssistantMessage(
            JSON.stringify({
              action: "flag",
              findings: [
                {
                  kind: "intent_drift",
                  file: "src/timer.ts",
                  excerpt: "export const INTERVAL_MS = 5 * 60_000;",
                  why: "Owner asked for a 60-second interval, not five minutes.",
                  blocking: true,
                },
              ],
            }),
          );
        }
        return fauxAssistantMessage(JSON.stringify({ action: "ok", findings: [] }));
      }),
    );
    pi.registerProvider(laneSkeptic.provider);
    return;
  }

  worker.setResponses([
    async (context) => {
      if (hasMessage(context, "CODEMODE_ONLY")) {
        return fauxAssistantMessage([
          fauxToolCall("codemode", {
            code: `await tools.change_dir({ path: ${JSON.stringify(cwd)} });
              return await tools.write({ path: "nested.md", content: "Nested edit.\\n" });`,
          }),
        ]);
      }
      if (hasMessage(context, "READ_ONLY_TRY_WRITE")) {
        return fauxAssistantMessage([
          fauxToolCall(
            "write",
            { path: "src/blocked.ts", content: "nope\n" },
            { id: "ro-write-1" },
          ),
        ]);
      }
      if (hasMessage(context, "TOOL_ERROR_LOOP")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "exit 1" }, { id: "err-1" })]);
      }
      if (hasMessage(context, "SAME_TURN_REPOSITORY_SWITCH")) {
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "same-turn.md", content: "Edited before switching.\n" }),
          fauxToolCall("change_dir", { path: cwd }),
        ]);
      }
      if (hasMessage(context, "VERIFY_IN_OTHER_REPOSITORY")) {
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "first.md", content: "Edited before shape check.\n" }),
        ]);
      }
      return fauxAssistantMessage([
        fauxToolCall("change_dir", { path: cwd }, { id: "enter-worktree" }),
        fauxToolCall(
          "write",
          { path: "src/timer.ts", content: "export const INTERVAL_MS = 5 * 60_000;\n" },
          { id: "timer" },
        ),
        fauxToolCall(
          "write",
          { path: "src/extra.ts", content: "export const ok = true;\n" },
          { id: "extra" },
        ),
      ]);
    },
    async (context) => {
      if (hasMessage(context, "CODEMODE_ONLY")) {
        return fauxAssistantMessage("FINISHED_NESTED_EDIT");
      }
      if (hasMessage(context, "READ_ONLY_TRY_WRITE")) {
        const blocked = hasMessage(context, "read-only");
        return fauxAssistantMessage(blocked ? "BLOCKED_AS_EXPECTED" : "UNEXPECTED");
      }
      if (hasMessage(context, "TOOL_ERROR_LOOP")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "exit 2" }, { id: "err-2" })]);
      }
      if (hasMessage(context, "SAME_TURN_REPOSITORY_SWITCH")) {
        return fauxAssistantMessage("DONE_AFTER_SWITCH");
      }
      if (hasMessage(context, "VERIFY_IN_OTHER_REPOSITORY")) {
        return fauxAssistantMessage([
          fauxToolCall("write", {
            path: "src/timer.ts",
            content: "export const INTERVAL_MS = 5 * 60_000;\n",
          }),
        ]);
      }
      if (hasMessage(context, "FIX_INTERVAL_TO_60S")) {
        fs.writeFileSync(path.join(cwd, "src", "timer.ts"), "export const INTERVAL_MS = 60_000;\n");
        return fauxAssistantMessage("FIXED_60S");
      }
      // Make a second edit after shape_check approval so final_diff + skeptic fire before settle.
      fs.writeFileSync(
        path.join(cwd, "src", "timer.ts"),
        "export const INTERVAL_MS = 5 * 60_000;\nexport const extra = 1;\n",
      );
      return fauxAssistantMessage("READY_TO_SHIP");
    },
    async (context) => {
      if (hasMessage(context, "TOOL_ERROR_LOOP")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "exit 3" }, { id: "err-3" })]);
      }
      if (hasMessage(context, "VERIFY_IN_OTHER_REPOSITORY")) {
        return fauxAssistantMessage([
          fauxToolCall("change_dir", { path: cwd }),
          fauxToolCall("write", { path: "second.md", content: "Edited in the second repo.\n" }),
        ]);
      }
      if (hasMessage(context, "FIX_INTERVAL_TO_60S")) {
        writeFileAtomic.sync(`${skepticLog}.worker`, JSON.stringify(context.messages));
        fs.writeFileSync(path.join(cwd, "src", "timer.ts"), "export const INTERVAL_MS = 60_000;\n");
        return fauxAssistantMessage("FIXED_AFTER_FINAL_STEER");
      }
      return fauxAssistantMessage("DONE_TURN_3");
    },
    async (context) => {
      if (hasMessage(context, "CONTINUE_IN_WORKTREE")) {
        fs.writeFileSync(path.join(cwd, "successor.md"), "Successor edit\n");
        return fauxAssistantMessage("CONTINUED");
      }
      if (hasMessage(context, "VERIFY_IN_OTHER_REPOSITORY")) {
        return fauxAssistantMessage("DONE_AFTER_VERIFICATION");
      }
      return fauxAssistantMessage("RECOVERED_AFTER_ERROR_STEER");
    },
  ]);
  pi.registerProvider(worker.provider);

  const skeptic = fauxProvider({
    provider: "overseer-skeptic-fixture",
    models: [{ id: "grounded-skeptic", reasoning: true }],
  });
  skeptic.setResponses([
    async (context) => {
      const text = JSON.stringify(context.messages);
      writeFileAtomic.sync(skepticLog, text);
      if (text.includes("INTERVAL_MS = 5 * 60_000")) {
        return fauxAssistantMessage(
          JSON.stringify({
            action: "flag",
            findings: [
              {
                kind: "intent_drift",
                file: "src/timer.ts",
                excerpt: "export const INTERVAL_MS = 5 * 60_000;",
                why: "Owner asked for a 60-second interval, not five minutes.",
                blocking: true,
              },
            ],
          }),
        );
      }
      return fauxAssistantMessage(JSON.stringify({ action: "ok", findings: [] }));
    },
    async (context) => {
      const previous = fs.existsSync(skepticLog) ? fs.readFileSync(skepticLog, "utf8") : "";
      writeFileAtomic.sync(skepticLog, `${previous}\n${JSON.stringify(context.messages)}`);
      return fauxAssistantMessage(JSON.stringify({ action: "ok", findings: [] }));
    },
    async () => fauxAssistantMessage(JSON.stringify({ action: "ok", findings: [] })),
  ]);
  pi.registerProvider(skeptic.provider);
}
