import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function provider(pi: ExtensionAPI): void {
  const fixture = fauxProvider({ provider: "mcp-fixture", models: [{ id: "fixture" }] });
  fixture.setResponses([
    ({ messages }) => {
      const prompt = messages.findLast(({ role }) => role === "user");
      const text = prompt?.role === "user" ? contentText(prompt.content) : "";
      const tools =
        text === "Call the MCP replacement"
          ? [fauxToolCall("mcp", {})]
          : [fauxToolCall("mcp__fixture__echo", { text: "child round trip" })];
      if (text === "Call the discovery replacements") {
        tools.push(fauxToolCall("codemode", {}), fauxToolCall("tool_search", {}));
      }
      return fauxAssistantMessage(tools, { stopReason: "toolUse" });
    },
    fauxAssistantMessage("Child completed the tool turn."),
  ]);
  pi.registerProvider(fixture.provider);
}
