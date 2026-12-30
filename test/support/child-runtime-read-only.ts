import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findPackageJSON } from "node:module";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { childRuntime } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry, type WorkingState } from "../../src/agent/host.ts";
import { assertValid } from "../../src/shared/schema.ts";
import { usageLaunch } from "./agent-launch.ts";

export const NATIVE_EDIT_TOOLS = ["edit", "write"] as const;
export const EDIT_SCHEMA_TOOLS = [
  "edit",
  "write",
  "apply_patch",
  "replace_text",
  "write_files",
] as const;
export const EXTENSION_EDIT_TOOLS = ["apply_patch", "replace_text", "write_files"] as const;
export const SUPPRESSED_FILE = "read-only-suppressed-tools.json";
export const suppressedSchema = obj({
  tools: arr(str()),
  inactive: opt(arr(str())),
  inactiveOverrides: opt(arr(str())),
});
const declaredValidator = compile(arr(str()));

type ParkHold = {
  readonly state: WorkingState;
  readonly release: () => Promise<void>;
};

export function isParkable(
  session: unknown,
): session is { acquireWorkingSession: (options: object) => Promise<ParkHold> } {
  return (
    typeof session === "object" &&
    session !== null &&
    "acquireWorkingSession" in session &&
    typeof Reflect.get(session, "acquireWorkingSession") === "function"
  );
}

export function writeEditorFixtureExtension(
  file: string,
  sdkRoot: string,
  logFile: string,
  defaultActiveFalse: readonly string[] = [],
  extraTools: readonly string[] = [],
): void {
  const aiManifest = findPackageJSON(
    "@earendil-works/pi-ai",
    pathToFileURL(path.join(sdkRoot, "dist/index.js")),
  );
  assert.ok(aiManifest !== undefined, "expected companion pi-ai package");
  const aiEntry = pathToFileURL(path.join(path.dirname(aiManifest), "dist/index.js")).href;
  fs.writeFileSync(
    file,
    `
import fs from "node:fs";
import * as piAi from ${JSON.stringify(aiEntry)};

const { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = piAi;
const optIn = new Set(${JSON.stringify(defaultActiveFalse)});

export default function editorFixture(pi) {
  for (const name of ${JSON.stringify([...EXTENSION_EDIT_TOOLS, ...extraTools])}) {
    pi.registerTool({
      name,
      label: name,
      description: "Edit tool schema fixture for " + name + " " + "x".repeat(400),
      ...(optIn.has(name) ? { defaultActive: false } : {}),
      parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
      execute: async () => ({ content: [{ type: "text", text: name }], details: undefined }),
    });
  }
  const core = createFauxCore({
    provider: "ro-schema-fixture",
    api: "anthropic-messages",
    models: [{ id: "test-model", reasoning: false }],
  });
  core.setResponses(
    Array.from({ length: 8 }, () => (context) => {
      const declared = getCurrentTools(context.messages).map((tool) => tool.name);
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(declared) + "\\n");
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") {
        fs.appendFileSync(${JSON.stringify(`${logFile}.tool-results`)}, JSON.stringify(last.content) + "\\n");
        return fauxAssistantMessage("result observed");
      }
      if (last?.role === "user") {
        const match = /FORCE_READ_ONLY_EDIT_([a-z_]+)/.exec(JSON.stringify(last.content));
        if (match?.[1] !== undefined) {
          return fauxAssistantMessage(
            fauxToolCall(match[1], { path: "src/blocked.ts", content: "nope\\n" }),
          );
        }
      }
      return fauxAssistantMessage("ok");
    }),
  );
  pi.registerProvider(
    createProvider({
      id: "ro-schema-fixture",
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }),
  );
}
`,
  );
}

export function readDeclared(logFile: string): string[][] {
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      assertValid(declaredValidator, value);
      return value;
    });
}

export function readToolResults(logFile: string): string[] {
  const file = `${logFile}.tool-results`;
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

export interface OpenedReadOnlyChild {
  readonly root: string;
  readonly sdk: Awaited<ReturnType<typeof loadSDK>>;
  readonly sessionFile: string;
  readonly session: Awaited<
    ReturnType<Awaited<ReturnType<typeof loadSDK>>["createAgentSessionRuntime"]>
  >["session"];
  readonly pi: ExtensionAPI;
  readonly logFile: string;
  readonly setReadOnly: (readOnly: boolean) => void;
}

export async function openChild(
  t: TestContext,
  options: {
    readonly readOnly: boolean;
    readonly saved?: WorkingState | undefined;
    readonly root?: string | undefined;
    readonly sessionFile?: string | undefined;
    readonly deactivateBeforeStart?: readonly string[] | undefined;
    readonly defaultActiveFalse?: readonly string[] | undefined;
    readonly extraTools?: readonly string[] | undefined;
    readonly settings?: Record<string, unknown> | undefined;
  },
): Promise<OpenedReadOnlyChild> {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
  if (options.root === undefined) {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  const extDir = path.join(agentDir, "extensions");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  if (options.settings !== undefined) {
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(options.settings));
  }
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const logFile = path.join(root, "declared.jsonl");
  if (!fs.existsSync(path.join(extDir, "editor-fixture.js"))) {
    writeEditorFixtureExtension(
      path.join(extDir, "editor-fixture.js"),
      sdkRoot,
      logFile,
      options.defaultActiveFalse,
      options.extraTools ?? [],
    );
  }
  const sessionFile = options.sessionFile ?? path.join(root, "child.jsonl");
  if (!fs.existsSync(sessionFile)) {
    const sessionManager = sdk.SessionManager.create(cwd, root);
    const header = sessionManager.getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
  }
  const reopened =
    options.saved !== undefined && sdk.openWorkingSession !== undefined
      ? sdk.openWorkingSession(options.saved)
      : sdk.SessionManager.open(sessionFile);
  const reopenedHeader = reopened.getHeader();
  assert.ok(reopenedHeader !== null);
  const baseLaunch: Launch = {
    ...usageLaunch(sessionFile),
    cwd,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionId: reopenedHeader.id,
    context: "fresh",
    provider: "ro-schema-fixture",
    model: "test-model",
    thinking: "off",
    trusted: true,
    ...(options.readOnly ? { readOnly: true } : {}),
  };
  let active = baseLaunch;
  let childPi: ExtensionAPI | undefined;
  const runtime = await sdk.createAgentSessionRuntime(
    childRuntime(sdk, baseLaunch, {
      directory: root,
      token: "tok",
      activeLaunch: () => active,
      saved: options.saved,
      started: (pi) => {
        childPi = pi;
      },
      tool: () => undefined,
    }),
    { cwd, agentDir, sessionManager: reopened },
  );
  t.after(() => runtime.dispose());
  if (options.deactivateBeforeStart !== undefined) {
    const drop = new Set(options.deactivateBeforeStart);
    runtime.session.setActiveToolsByName(
      runtime.session.getActiveToolNames().filter((name) => !drop.has(name)),
    );
  }
  await runtime.session.bindExtensions({ mode: "print" });
  assert.ok(childPi !== undefined);
  return {
    root,
    sdk,
    sessionFile,
    session: runtime.session,
    pi: childPi,
    logFile,
    setReadOnly(readOnly: boolean): void {
      const { readOnly: _previous, ...rest } = baseLaunch;
      active = readOnly ? { ...rest, readOnly: true } : rest;
    },
  };
}

export async function park(
  child: Awaited<ReturnType<typeof openChild>>,
): Promise<WorkingState | undefined> {
  if (!isParkable(child.session)) {
    // Official Pi reopens the session journal without a native working-session snapshot.
    assert.equal(child.sdk.openWorkingSession, undefined);
    return undefined;
  }
  const hold = await child.session.acquireWorkingSession({
    boundary: "settled",
    entries: "journal",
  });
  try {
    return hold.state;
  } finally {
    await hold.release();
  }
}
