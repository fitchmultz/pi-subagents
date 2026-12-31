import fs from "node:fs";
import * as path from "node:path";

export function installMultiModelProvider(agentDir: string): void {
  const extensions = path.join(agentDir, "extensions");
  fs.mkdirSync(extensions, { recursive: true });
  fs.writeFileSync(
    path.join(extensions, "models.js"),
    `
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import fs from "node:fs";

export default function models(pi) {
  pi.on("session_start", (_, ctx) => {
    const watcher = fs.watch(".", (_, file) => {
      if (file === "drift-model" && fs.existsSync(file)) {
        const target = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.unlinkSync(file);
        void pi.setModel(ctx.modelRegistry.find("google", target));
      }
    });
    pi.on("session_shutdown", () => watcher.close());
  });
  for (const [provider, api, modelList] of [
    ["google", "google-interactions", [
      { id: "gemini-4-carbon", reasoning: true },
      { id: "gemini-4-neon", reasoning: true },
      { id: "gemini-4-other", reasoning: true },
    ]],
    ["chatgpt-rotate", "openai-codex-responses", [
      { id: "gpt-6.3-astra", reasoning: true },
    ]],
  ]) {
    const core = createFauxCore({ provider, api, models: modelList });
    core.setResponses(Array(32).fill(async (_context, options) => {
      const reply = fauxAssistantMessage(JSON.stringify({
        provider,
        model: options.modelId ?? options.model ?? modelList[0].id,
        thinking: options.reasoning,
        persistent: options.persistent === true,
      }));
      if (provider === "chatgpt-rotate") {
        reply.persistentDeadline = { deadline: "2030-01-01T00:00:00Z", reason: "activated" };
      }
      return reply;
    }));
    pi.registerProvider(createProvider({
      id: provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models.map((model) =>
        provider === "chatgpt-rotate"
          ? { ...model, compat: { supportsPersistentMode: true } }
          : model
      ),
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }));
  }
}
`,
  );
}
