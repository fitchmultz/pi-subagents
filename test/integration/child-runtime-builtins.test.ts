import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { childRuntime } from "../../src/agent/child-runtime.ts";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { setTestEnv } from "../support/cleanup.ts";
import { dead, repo } from "../support/single-agent-runtime.ts";

const provider = path.join(repo, "test/fixtures/child-runtime-mcp-provider.ts");
const server = path.join(repo, "test/fixtures/child-runtime-mcp-stdio.ts");
const nativeCall = ["mcp__fixture__echo", false, "stdio echo: child round trip"];
const scenarios = [
  {
    prompt: "Call native MCP",
    tools: [],
    results: [nativeCall],
    omittedBuiltins: [],
  },
  {
    prompt: "Call the MCP replacement",
    tools: ["mcp"],
    results: [["mcp", false, "replacement: mcp"]],
    omittedBuiltins: ["builtin:mcp"],
  },
  {
    prompt: "Call the discovery replacements",
    tools: ["codemode", "tool_search"],
    results: [
      nativeCall,
      ["codemode", false, "replacement: codemode"],
      ["tool_search", false, "replacement: tool_search"],
    ],
    omittedBuiltins: ["builtin:codemode", "builtin:tool-search"],
  },
];

for (const { prompt, tools, results, omittedBuiltins } of scenarios) {
  nodeTest(`child tools: ${prompt}`, async (t) => {
    const home = process.env["PI_SUBAGENTS_TEST_SUITE_HOME"];
    assert.ok(home !== undefined);
    using temp = fs.mkdtempDisposableSync(path.join(home, "builtins-"));
    const { path: root } = temp;
    const cwd = path.join(root, "project");
    const agentDir = path.join(root, "agent");
    const sessions = path.join(root, "sessions");
    for (const dir of [cwd, agentDir, sessions]) {
      fs.mkdirSync(dir);
    }
    setTestEnv(t, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" });
    const replacesMcp = tools.includes("mcp");
    const replacementFile = path.join(root, "replacement.mjs");
    if (tools.length > 0) {
      fs.writeFileSync(
        replacementFile,
        `
export default function replacement(pi) {
  // Native MCP has a /mcp command; the replacement also supplies its own gateway.
  ${replacesMcp ? 'pi.registerCommand("mcp", { handler: async () => {} });' : ""}
  for (const name of ${JSON.stringify(tools)}) {
    pi.registerTool({
      name, label: name, description: "Fixture replacement",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({
        content: [{ type: "text", text: "replacement: " + name }], details: undefined,
      }),
    });
  }
}
`,
      );
    }
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: tools.length > 0 ? [replacementFile] : [],
        defaultTools: ["+codemode", "+tool_search"],
        retry: { enabled: false },
      }),
    );
    const log = path.join(root, "stdio.log");
    fs.writeFileSync(log, "");
    fs.writeFileSync(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [server, log], exposure: "direct" },
        },
      }),
    );

    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const seed = sdk.SessionManager.create(cwd, sessions);
    const sessionFile = seed.getSessionFile();
    assert.ok(sessionFile !== undefined);
    fs.writeFileSync(sessionFile, `${JSON.stringify(seed.getHeader())}\n`);
    const sessionManager = sdk.SessionManager.open(sessionFile);
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        {
          ...usageLaunch(sessionFile),
          cwd,
          agentDir,
          sdk: sdkRoot,
          entry: provider,
          sessionId: sessionManager.getSessionId(),
          provider: "mcp-fixture",
          model: "fixture",
          prompt,
          trusted: true,
        },
        {
          directory: root,
          token: "fixture-token",
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
      ),
      { cwd, agentDir, sessionManager },
    );
    const { session } = runtime;
    let retainedBuiltins: string[];
    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt(prompt, { expandPromptTemplates: false });
      await session.waitForIdle();
      const reply = session.messages.at(-1);
      assert.equal(reply?.role, "assistant");
      assert.equal(contentText(reply.content), "Child completed the tool turn.");
      for (const name of ["codemode", "tool_search"]) {
        assert.ok(session.getActiveToolNames().includes(name), `${name} stays available`);
      }
      assert.deepEqual(
        session.messages
          .filter((message) => message.role === "toolResult")
          .map((message) => [message.toolName, message.isError, contentText(message.content)]),
        results,
      );
      retainedBuiltins = runtime.services.resourceLoader
        .getExtensions()
        .extensions.map(({ path: entry }) => entry)
        .filter((entry) =>
          ["builtin:mcp", "builtin:codemode", "builtin:tool-search"].includes(entry),
        );
    } finally {
      await runtime.dispose();
    }
    const wire = fs.readFileSync(log, "utf8");
    if (replacesMcp) {
      assert.equal(wire, "", "a replacement must not start or connect the native MCP server");
    } else {
      assert.match(wire, /^start \d+\ninitialize\ntools\/list\ntools\/call\nstop\n$/);
      assert.ok(dead(Number(/^start (\d+)/.exec(wire)?.[1])));
    }
    assert.deepEqual(
      [...retainedBuiltins].sort(),
      ["builtin:codemode", "builtin:mcp", "builtin:tool-search"].filter(
        (name) => !omittedBuiltins.includes(name),
      ),
    );
  });
}
