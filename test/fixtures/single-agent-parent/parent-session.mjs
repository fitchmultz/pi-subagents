import { assertValid } from "../../../src/shared/schema.ts";
import { isCustomMessageEntry } from "./harness.mjs";
import { SettingsExtensionsValidator, isCompletionIdentity } from "./records.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @param {ReturnType<typeof import("./fixture-setup.mjs").prepareFixture> & {
 *   root: string,
 *   repo: string,
 *   sdkRoot: string,
 *   phase: string,
 *   sdk: Awaited<ReturnType<typeof import("../../../src/agent/host.ts").loadSDK>>,
 *   seed: ReturnType<typeof import("./fixture-setup.mjs").readSeed>["seed"],
 *   nativeAI: Awaited<ReturnType<typeof import("../../support/native-host.ts").loadNativeAI>>,
 *   agents: typeof import("../../../src/agent/index.ts").default,
 *   intercom: typeof import("../../../src/pi-intercom/index.ts").default | undefined,
 * }} fixture
 */
export async function openParentSession({
  root,
  repo,
  sdkRoot,
  phase,
  cwd,
  agentDir,
  sessionless,
  sdk,
  seed,
  nativeAI,
  agents,
  intercom,
}) {
  const { fauxProvider, fauxAssistantMessage, InMemoryCredentialStore } = nativeAI;
  function parentManager() {
    if (sessionless) {
      return sdk.SessionManager.inMemory(cwd);
    }
    if (phase === "foreign") {
      return sdk.SessionManager.create(cwd, path.join(root, "parent-sessions"));
    }
    if (phase === "fork-owner") {
      assert.ok(seed !== undefined, "seed.json is required for forked launches");
      return sdk.SessionManager.forkFrom(
        seed.sessionFile ?? "",
        cwd,
        path.join(root, "fork-sessions"),
      );
    }
    if (seed) {
      return sdk.SessionManager.open(seed.sessionFile ?? "");
    }
    return sdk.SessionManager.create(cwd, path.join(root, "parent-sessions"));
  }
  const manager = parentManager();
  const faux = fauxProvider({
    provider: "single-agent-parent",
    models: [{ id: "parent-model", reasoning: true }],
  });
  const models = await sdk.ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  models.registerNativeProvider(faux.provider);
  models.registerNativeProvider(
    fauxProvider({
      provider: "single-agent-fixture",
      models: [
        { id: "literal-model", reasoning: true },
        { id: "literal-model:high", reasoning: true },
        { id: "literal-model:exacto", reasoning: true },
        { id: "nested/model", reasoning: true },
      ],
    }).provider,
  );
  faux.setResponses([fauxAssistantMessage("PARENT_STARTUP_LITERAL")]);
  /** @type {unknown[]} */
  const errors = [];
  let networkRequests = 0;
  globalThis.fetch = async () => {
    networkRequests++;
    throw new Error("No network allowed");
  };
  if (phase.startsWith("crash-")) {
    const append = manager.appendCustomMessageEntry.bind(manager);
    manager.appendCustomMessageEntry = (
      /** @type {string} */ customType,
      /** @type {string | (import("@earendil-works/pi-ai").TextContent | import("@earendil-works/pi-ai").ImageContent)[]} */ content,
      /** @type {boolean} */ display,
      /** @type {unknown} */ details,
    ) => {
      if (customType !== "agent-completion") {
        return append(customType, content, display, details);
      }
      if (phase === "crash-after") {
        append(customType, content, display, details);
      }
      fs.writeFileSync(
        path.join(root, `${phase}.json`),
        JSON.stringify({ entries: manager.getEntries() }),
      );
      process.kill(process.pid, "SIGKILL");
      return "";
    };
  }
  if (sessionless) {
    // A redelivered completion repeats without bound; exit at the first native duplicate.
    const identity = (/** @type {string} */ type, /** @type {unknown} */ details) => {
      if (isCompletionIdentity(details) && type === "agent-completion") {
        return details.id;
      }
      return;
    };
    const append = manager.appendCustomMessageEntry.bind(manager);
    manager.appendCustomMessageEntry = (
      /** @type {string} */ customType,
      /** @type {string | (import("@earendil-works/pi-ai").TextContent | import("@earendil-works/pi-ai").ImageContent)[]} */ content,
      /** @type {boolean} */ display,
      /** @type {unknown} */ details,
    ) => {
      const entryId = append(customType, content, display, details);
      const id = identity(customType, details);
      if (
        id !== undefined &&
        manager
          .getEntries()
          .filter(isCustomMessageEntry)
          .filter(
            (entry) =>
              entry.customType === customType && identity(customType, entry.details) === id,
          ).length > 1
      ) {
        console.error(`Duplicate native ${customType} entry ${entryId} for ${id}`);
        process.exit(1);
      }
      return entryId;
    };
  }
  const settings = sdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    // Native peekQueuedMessages previews only the next turn's selected messages.
    ...(phase === "queue-retain" ? { steeringMode: "all" } : {}),
    ...(phase === "queue-steer" || phase === "queue-retain-one"
      ? { steeringMode: "one-at-a-time" }
      : {}),
  });
  settings.setProjectTrusted(true);
  if (phase === "extension-handle-exit") {
    const trigger = path.join(root, "extension-trigger.txt");
    fs.writeFileSync(trigger, "");
    const extension = path.join(root, "file-trigger.ts");
    fs.writeFileSync(
      extension,
      fs
        .readFileSync(path.join(sdkRoot, "examples/extensions/file-trigger.ts"), "utf8")
        .replace('"/tmp/agent-trigger.txt"', JSON.stringify(trigger)),
    );
    // Simulate requestStop's delayed SIGTERM arriving while runtime.dispose() runs session_shutdown.
    const lateSigterm = path.join(root, "late-sigterm.mjs");
    fs.writeFileSync(
      lateSigterm,
      'export default function (pi) { pi.on("session_shutdown", async () => { process.kill(process.pid, "SIGTERM"); await new Promise((resolve) => setTimeout(resolve, 25)); }); }\n',
    );
    const file = path.join(agentDir, "settings.json");
    /** @type {unknown} */
    const configured = JSON.parse(fs.readFileSync(file, "utf8"));
    assertValid(SettingsExtensionsValidator, configured);
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...configured,
        extensions: [...configured.extensions, extension, lateSigterm],
      }),
    );
  }
  /** @type {string | undefined} */
  let cwdOwner;
  if (
    phase === "cwd" ||
    phase === "cwd-reopen" ||
    phase === "cwd-continue-override" ||
    phase.startsWith("cwd-invalid-")
  ) {
    const source =
      process.env["SINGLE_AGENT_CWD_OWNER"] ??
      path.join(repo, "test/fixtures/native-execution-cwd-owner.ts");
    cwdOwner = path.join(root, "pi-change-working-dir/index.mjs");
    fs.mkdirSync(path.dirname(cwdOwner), { recursive: true });
    const invalid = phase.replace("cwd-invalid-", "");
    if (phase.startsWith("cwd-invalid-")) {
      fs.writeFileSync(
        cwdOwner,
        `
      export default function(pi) {
        let ctx; pi.on('session_start',(_,c)=>{ctx=c;});
        pi.registerCommand('cwd',{handler:async()=>{}});
        pi.registerTool({
          name: 'change_dir',
          label: 'change_dir',
          description: 'change_dir',
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [], details: {} }; },
        });
        for(const event of ['resolve','set']) pi.events.on('pi-change-working-dir:'+event+'-execution-cwd',r=>{
          if(!ctx || r.sessionManager!==ctx.sessionManager || ${JSON.stringify(invalid)}==='missing-resolver') return;
          if(event==='set' && ${JSON.stringify(invalid)}==='missing-setter') return;
          r.result={cwd:ctx.cwd,...(${JSON.stringify(invalid)}==='error'?{error:'CWD_OWNER_CONTROLLED_ERROR'}:{})};
          if(event==='set' && ${JSON.stringify(invalid)}!=='wrong-directory') r.result={cwd:r.path};
          if(event==='set' && ${JSON.stringify(invalid)}==='wrong-directory') r.result={cwd:${JSON.stringify(cwd)}};
        });
      }
    `,
      );
    } else if (process.env["SINGLE_AGENT_CWD_OWNER"] !== undefined) {
      cwdOwner = source;
    } else {
      fs.writeFileSync(
        cwdOwner,
        `
      import owner from ${JSON.stringify(pathToFileURL(source).href)};
      export default function(pi) {
        owner(pi);
        pi.on('tool_call',(event,ctx)=>{
          if(event.toolName!=='bash') return;
          const r={sessionManager:ctx.sessionManager};
          pi.events.emit('pi-change-working-dir:resolve-execution-cwd',r);
          event.input.command='cd '+JSON.stringify(r.result.cwd)+'\\n'+event.input.command;
        });
      }
    `,
      );
    }
    const file = path.join(agentDir, "settings.json");
    /** @type {unknown} */
    const parsedSettings = JSON.parse(fs.readFileSync(file, "utf8"));
    assertValid(SettingsExtensionsValidator, parsedSettings);
    const configured = parsedSettings;
    fs.writeFileSync(
      file,
      JSON.stringify({ ...configured, extensions: [...configured.extensions, cwdOwner] }),
    );
  }
  /** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI | undefined} */
  let agentAPI;
  /** @type {{ toolCallId: string, isError?: boolean, result?: { content?: unknown, details?: unknown } }[]} */
  const toolEnds = [];
  const services = await sdk.createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager: settings,
    modelRuntime: models,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      extensionFactories: [
        (pi) => {
          agentAPI = pi;
          agents(pi);
          intercom?.(pi);
          pi.on("tool_execution_end", (event) => {
            toolEnds.push(structuredClone(event));
          });
        },
        // The inventory phase reads the list through a real script, as agents do.
        ...(phase === "inventory" || phase === "inspect-siblings"
          ? [sdk.createCodemodeExtension({ mode: "on", models: false })]
          : []),
      ],
      additionalExtensionPaths: cwdOwner !== undefined ? [cwdOwner] : [],
    },
  });
  const loader = services.resourceLoader;
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await sdk.createAgentSessionRuntime(
    async ({ sessionManager }) => ({
      ...(await sdk.createAgentSessionFromServices({
        services,
        sessionManager,
        model: faux.getModel(),
        thinkingLevel: "high",
      })),
      services,
      diagnostics: services.diagnostics,
    }),
    {
      cwd,
      agentDir,
      sessionManager: manager,
    },
  );
  const { session } = runtime;
  await session.bindExtensions({
    mode: "print",
    onError: (error) => {
      errors.push(error);
    },
  });
  return {
    manager,
    faux,
    models,
    errors,
    settings,
    cwdOwner,
    toolEnds,
    runtime,
    session,
    getAgentAPI: () => agentAPI,
    getNetworkRequests: () => networkRequests,
  };
}
