import fs from "node:fs";
import * as path from "node:path";

export const astra = "chatgpt-rotate/gpt-6.3-astra";
export const hostError =
  "persistent: true requires Fitch Pi persistent mode support on the active host.";

// Both processes load the same offline provider. Return what reached streamSimple,
// independently of the launch receipt and the worker's native session snapshot.
export function installProvider(agentDir: string, project = false): void {
  const dir = path.join(agentDir, "extensions");
  fs.mkdirSync(dir, { recursive: true });
  if (project) {
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1 } }),
    );
    fs.writeFileSync(
      path.join(agentDir, "../provider-config.json"),
      JSON.stringify(["project-only", "openai-responses", "gpt-6.3-astra"]),
    );
  }
  fs.writeFileSync(
    path.join(dir, "responses.js"),
    `
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, createProvider, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  if (!${project} && process.env.PI_INTERCOM_PARENT_SESSION_ID) {
    const now = performance.now.bind(performance);
    let start;
    performance.now = () => {
      if (start === undefined && fs.existsSync("park-" + process.pid)) start = now();
      return start === undefined ? now() : start + (now() - start) * 1000;
    };
  }
  if (${project}) {
    globalThis.__LEAKED = true;
    if (!process.env.PI_INTERCOM_PARENT_SESSION_ID ||
        process.env.PI_INTERCOM_PARENT_SESSION_ID !== process.env.PI_INTERCOM_ROOT_SESSION_ID) {
      throw new Error("Missing child lineage");
    }
    pi.on("session_before_compact", ({ preparation, branchEntries, customInstructions }) => ({
      compaction: {
        ...preparation,
        summary: "Compacted by the fixture",
        firstKeptEntryId: customInstructions === "reset" ? branchEntries.at(-1).id : preparation.firstKeptEntryId,
      },
    }));
    pi.on("input", event => {
      if (event.text === "Handle locally") {
        fs.writeFileSync("handled", "");
        return { action: "handled" };
      }
    });
    pi.on("session_start", (_, ctx) => {
      const watcher = fs.watch(".", (_, file) => {
        if (file === "wake" && fs.existsSync(file)) {
          fs.unlinkSync(file);
          pi.sendMessage({customType: "wake", content: "Independent turn", display: false}, {triggerTurn: true});
        }
        if ((file === "compact" || file === "reset") && fs.existsSync(file)) {
          fs.unlinkSync(file);
          pi.sendMessage({customType: "tail", content: "Kept after compaction", display: false});
          // This entry has no model messages, so keeping only it resets the hosted window.
          if (file === "reset") pi.appendEntry("reset", {});
          const publishDone = (text) => {
            const tmp = file + "-done.tmp";
            fs.writeFileSync(tmp, text);
            fs.renameSync(tmp, file + "-done");
          };
          ctx.compact({
            customInstructions: file,
            onComplete: () => publishDone("ok"),
            onError: error => publishDone(error.message || "error"),
          });
        }
        if (file === "switch" && fs.existsSync(file)) {
          fs.unlinkSync(file);
          void pi.setModel(ctx.modelRegistry.find("chatgpt-rotate", "gpt-6.3-astra"));
        }
      });
      pi.on("session_shutdown", () => watcher.close());
    });
  }
  for (const [provider, api, id] of ${project} ? [
    JSON.parse(fs.readFileSync("./provider-config.json", "utf8")),
  ] : [
    ["google", "google-interactions", "gemini-4-carbon"],
    ["chatgpt-rotate", "openai-codex-responses", "gpt-6.3-astra"],
  ]) {
    const core = createFauxCore({ provider, api, models: [{ id, reasoning: true }] });
    core.setResponses(Array(12).fill(async (context, options) => {
      if (provider === "google") return fauxAssistantMessage("Received");
      if (fs.existsSync("hold")) {
        fs.writeFileSync("request", "started");
        while (fs.existsSync("hold")) await delay(10, undefined, { signal: options.signal });
      }
      const tools = getCurrentTools(context.messages.filter(m => m.role === "system"));
      const reply = fauxAssistantMessage(JSON.stringify({
        persistent: options.persistent === true,
        thinking: options.reasoning,
        clock: tools.some(t => t.name === "clock"),
        renewed: options.renewPersistentDeadline || undefined,
      }));
      if (provider === "project-only") {
        reply.persistentDeadline = { deadline: "2030-01-01T00:00:00Z", reason: "activated" };
        if (fs.existsSync("handled")) {
          fs.unlinkSync("handled");
          fs.writeFileSync("wake-renewal", String(options.renewPersistentDeadline === true));
        } else if (fs.existsSync("expire")) {
          fs.unlinkSync("expire");
          reply.stopReason = "length";
          reply.rawStopReason = "incomplete.reasoning_deadline_exceeded";
        }
      }
      return reply;
    }));
    pi.registerProvider(createProvider({
      id: provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models.map(model => provider === "google" ? model :
        { ...model, compat: { supportsPersistentMode: true } }),
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }));
  }
}
`,
  );
}
